import { capabilityNode, expandCapability } from "./test/capability-tree-queries";
import { readDataModeSetting, resetDataModeSession, writeDataModeSetting, DATA_MODE_STORAGE_KEY } from "./data-mode";
import { NOTIFICATIONS_STORAGE_KEY, NotificationsProvider, PUSH_PENDING_DELETE_STORAGE_KEY, PUSH_SUBSCRIPTION_ENDPOINT_DIGEST_STORAGE_KEY, PUSH_SUBSCRIPTION_ID_STORAGE_KEY } from "./notifications";
import { loadHostUpdate, resetHostUpdateState } from "./host-update";
import { type ProviderCatalogState } from "./console-store";
import { api, ApiError } from "./api";
import { capabilityActions, capabilitySnapshot, credentialSnapshot } from "./test/capability-fixtures";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { page, userEvent } from "@vitest/browser/context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discardSettingsDraft, setSettingsDraft } from "./settings-drafts";
import { agent } from "./test/fixtures";
import { mobileHistoryEntry, routeWriteState } from "./mobile-history";
import { expectReadableType } from "./test/settings-system-checks";
import "./styles.css";
const storeMock = vi.hoisted(() => ({
  loading: false,
  bootstrap: { threads: [], console: { hostName: "console-host", displayName: "console-host", theme: "ocean" as const, appearance: { name: "Garden Console", theme: "ocean" as const, monogram: "GC" }, build: { version: "1.2.3", commit: "a".repeat(40) } } },
  error: null,
  actionError: null as string | null,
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
  selectThread: vi.fn(),
  renameThread: vi.fn(),
  setAgentPinned: vi.fn(),
  setAgentRunDefaults: vi.fn(),
  clearAgentRunDefaults: vi.fn(),
  catalogByProvider: {} as Record<string, ProviderCatalogState>,
  catalogBySource: {} as Record<string, Record<string, ProviderCatalogState>>,
  ensureProviderCatalog: vi.fn(),
  setShowArchived: vi.fn(),
  setShowOfflineAgents: vi.fn(),
  selectAgent: vi.fn(),
  clearCachedData: vi.fn(async (): Promise<import("./thread-persistence").CacheClearResult> => ({ status: "cleared" })),
  clearError: vi.fn(),
  retry: vi.fn(),
  retrySelection: vi.fn(),
  hasServerSnapshot: true,
  setConversationVisible: vi.fn(),
  setNavigationDestination: vi.fn(),
}));

/** A Settings type role resolves from the design system's tokens (settings-system.css), never from one page's own number. */
const settingsType = (element: Element, role: "page" | "title" | "body" | "help" | "meta" | "code") => getComputedStyle(element).getPropertyValue(`--settings-type-${role}`).trim();

vi.mock("./console-store", () => ({
  useConsoleStore: () => storeMock,
}));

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

vi.mock("./components/dashboard/Dashboard", async () => {
  const { DataModeIndicator } = await import("./components/DataModeIndicator");
  return {
    Dashboard: ({
      onNavigate,
      onCloseProject,
    }: {
      readonly onNavigate?: () => void;
      readonly onCloseProject?: () => void;
    }) => (
      <div data-testid="dashboard">
        <input aria-label="Search conversations" />
        <button type="button" onClick={() => window.dispatchEvent(new CustomEvent("mono-agent:agent-settings"))}>Agent settings gear</button>
        <button type="button" onClick={onNavigate}>Open a conversation</button>
        <button type="button" onClick={onNavigate}>Open a running card</button>
        <button type="button" onClick={onNavigate}>Open an automation</button>
        <button type="button" onClick={onNavigate}>New conversation</button>
        <DataModeIndicator />
        {storeMock.openProjectId !== null && (
          <button type="button" onClick={onCloseProject}>Back to project conversations</button>
        )}
      </div>
    ),
  };
});

const latestRestart = vi.hoisted(() => vi.fn().mockResolvedValue(null));
vi.mock("./api", async (original) => {
  const module = await original<typeof import("./api")>();
  return { ...module, api: { ...module.api, latestAgentRestart: latestRestart } };
});
import { App } from "./App";
type Navigation = { readonly currentEntry: { readonly index: number; readonly key: string }; traverseTo(key: string): { readonly finished: Promise<unknown> } };
const navigation = (): Navigation => (window as unknown as { navigation: Navigation }).navigation;
const position = (): number => navigation().currentEntry.index;
// Chromium keeps 50 session history entries per tab and drops the oldest, so
// every index this file compares shifts once its own entries pass that cap.
// Left in place, each case's pushes stack on the last, and the cases near the
// end of the file run within a few entries of it. Return to the entry each
// case began on, so the next case's first push discards what this one left.
// By its key, never by distance: a Back the app issued as a case ended (a
// swipe or Escape close) may still be in flight, and a relative go() on top
// of it steps past this frame's first entry into the test runner's own page,
// which closes it ("Browser connection was closed") and ends the whole run.
let firstEntry = 0;
let firstKey = "";
beforeEach(() => { firstEntry = position(); firstKey = navigation().currentEntry.key; });
afterEach(async () => {
  cleanup();
  if (navigation().currentEntry.key !== firstKey) await navigation().traverseTo(firstKey).finished.catch(() => undefined);
  await waitFor(() => expect(position()).toBe(firstEntry));
});
beforeEach(() => {
  window.history.replaceState(null, "", "/");
  storeMock.selectedAgent = agent("atlas", { label: "Atlas", restart: { supported: true } }) as never;
  storeMock.agents = [];
  storeMock.catalogByProvider = {};
  storeMock.catalogBySource = {};
  storeMock.ensureProviderCatalog.mockReset();
  storeMock.openProjectId = null;
  storeMock.actionError = null;
  storeMock.setAgentPinned.mockReset();
  storeMock.setAgentRunDefaults.mockReset();
  storeMock.createThread.mockClear();
  storeMock.setNavigationDestination.mockClear();
  storeMock.selectAgent.mockClear();
  storeMock.setConversationVisible.mockClear();
  latestRestart.mockClear();
});
it("keeps new conversation in the global palette and preserves its direct shortcut", async () => {
  await page.viewport(1280, 800);
  storeMock.createThread.mockResolvedValue(undefined);
  render(<App />);
  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  const palette = await screen.findByRole("dialog", { name: "Command palette" });
  expect(within(palette).queryByRole("option", { name: /Choose model/u })).toBeNull();
  fireEvent.click(within(palette).getByRole("option", { name: /^New conversation\b/u }));
  await waitFor(() => expect(storeMock.createThread).toHaveBeenCalledOnce());
  fireEvent.keyDown(window, { key: "O", metaKey: true, shiftKey: true });
  await waitFor(() => expect(storeMock.createThread).toHaveBeenCalledTimes(2));
});

it("returns each case to its first entry even when the app's own Back is still in flight as the case ends", () => {
  // The next case runs only if the runner's page survived: a relative return would have left this frame.
  window.history.pushState(null, "", "/?settings=directory");
  expect(position()).toBe(firstEntry + 1);
  window.history.back();
});

describe("settings screen navigation", () => {
  it("covers the entire 360px viewport after the entrance animation and keeps the shell inert", async () => {
    await page.viewport(360, 780);
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    const surface = document.querySelector<HTMLElement>(".settings-region")!;
    await waitFor(() => expect(surface.getBoundingClientRect().left).toBeCloseTo(0, 0));
    expect(surface.getBoundingClientRect().width).toBe(360);
    expect(surface.getBoundingClientRect().right).toBe(360);
    expect(getComputedStyle(surface).position).toBe("fixed");
    expect(document.querySelector(".dashboard-panel")!.hasAttribute("inert")).toBe(true);
    expect(document.querySelector(".chat-region")!.hasAttribute("inert")).toBe(true);
    expect(surface.contains(document.elementFromPoint(8, 400))).toBe(true);
    const back = screen.getByRole("button", { name: "Back from settings" }).getBoundingClientRect();
    const title = screen.getByRole("heading", { name: "Settings", level: 1 }).getBoundingClientRect();
    const pin = screen.getByRole("button", { name: "Pin Atlas first" }).getBoundingClientRect();
    expect(back.width).toBeGreaterThanOrEqual(44);
    expect(title.top).toBeLessThan(pin.top);
    expect(pin.bottom).toBeLessThan(780);
    expect(document.querySelectorAll(".settings-content")).toHaveLength(1);

  });
  it("keeps a desktop list-row focus when navigating without settings open (R1)", async () => {
    await page.viewport(1200, 800);
    render(<App />);
    const row = screen.getByRole("button", { name: "Open a conversation" });
    row.focus();
    row.click();
    await new Promise((resolve) => window.setTimeout(resolve, 20));
    expect(document.activeElement).toBe(row);
  });
  it("opens on desktop without writing history, closes on Escape and gates read marking", async () => {
    await page.viewport(1200, 800);
    storeMock.selectedAgent = agent("atlas", { label: "Atlas", restart: { supported: true },
      build: { version: "1.2.3", commit: "b".repeat(40) } }) as never;
    const start = position();
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    expect(screen.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Restart & status" }));
    await screen.findByText("No recent restart");
    expect(screen.getByText("Running now")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "About this agent" }));
    const rows = [...document.querySelectorAll(".settings-agent-fact-row")];
    expect(rows.map(row => row.querySelector(".settings-row-title")?.textContent)).toEqual(["Agent build", "Source", "Supports"]);
    const columns = rows.map(row => Math.round(row.querySelector(".settings-row-value")!.getBoundingClientRect().left));
    expect(new Set(columns).size).toBe(1);
    expect(getComputedStyle(rows[1]!.querySelector("code")!).fontFamily).toContain("mono");
    expect(getComputedStyle(rows[1]!.querySelector("code")!).fontSize).toBe(settingsType(rows[1]!, "code"));
    const agentBuild = screen.getByText("1.2.3 · bbbbbbbb").getBoundingClientRect();
    const mismatch = screen.getByText("Differs from console").getBoundingClientRect();
    expect(mismatch.top).toBeGreaterThanOrEqual(agentBuild.bottom);
    expect(Math.round(mismatch.left)).toBe(columns[0]);
    fireEvent.click(screen.getByRole("button", { name: /Console Shared by all agents/, expanded: false }));
    fireEvent.click(screen.getByRole("button", { name: "About this console" }));
    expect(screen.getByText("Console build")).toBeVisible();
    expect(screen.getAllByRole("main")).toHaveLength(1);
    expect(document.querySelector(".dashboard-panel")!.hasAttribute("inert")).toBe(false);
    expect(document.querySelector(".chat-region")!.hasAttribute("inert")).toBe(true);
    expect(position()).toBe(start);
    await waitFor(() => expect(storeMock.setConversationVisible).toHaveBeenLastCalledWith(false));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector(".settings-screen")).toBeNull();
    expect(position()).toBe(start);
    await waitFor(() => expect(storeMock.setConversationVisible).toHaveBeenLastCalledWith(true));
  });
  it("keeps live Dashboard search focus across a provider generation remount (R2)", async () => {
    await page.viewport(1200, 800);
    const view = render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    const search = screen.getByRole("textbox", { name: "Search conversations" });
    search.focus();
    expect(document.activeElement).toBe(search);
    storeMock.selectedAgent = agent("atlas", { label: "Atlas", restart: { supported: true }, generation: "next-generation" }) as never;
    view.rerender(<App />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible());
    expect(document.activeElement).toBe(search);
    expect(document.querySelectorAll('.settings-workspace > [role="status"]')).toHaveLength(1);
  });
  it("keeps a model picker open when only the provider owner generation changes (R2)", async () => {
    await page.viewport(1200, 800);
    const view = render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    fireEvent.click(screen.getByRole("button", { name: "New conversations" }));
    fireEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
    await waitFor(() => expect(document.querySelector('[data-slot="model-selector-content"]')).not.toBeNull());
    const picker = document.querySelector('[data-slot="model-selector-content"]');
    storeMock.selectedAgent = agent("atlas", { label: "Atlas", restart: { supported: true }, generation: "picker-next" }) as never;
    view.rerender(<App />);
    expect(picker?.isConnected).toBe(true);
    expect(document.querySelector('[data-slot="model-selector-content"]')).toBe(picker);
  });
  it("lets a nested picker consume Escape before closing the screen (A18)", async () => {
    await page.viewport(1200, 800);
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    fireEvent.click(screen.getByRole("button", { name: "New conversations" }));
    fireEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
    await waitFor(() => expect(document.querySelector('[data-slot="model-selector-content"]')).not.toBeNull());
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(document.querySelector('[data-slot="model-selector-content"]')).toBeNull());
    expect(screen.getByRole("button", { name: "Close settings" })).toBeVisible();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("button", { name: "Close settings" })).toBeNull();
  });
  it("pushes one page on a phone, then Back and Forward restore it", async () => {
    await page.viewport(390, 844);
    const start = position();
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    expect(screen.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
    expect(position()).toBe(start + 1);
    window.history.back();
    await waitFor(() => expect(document.querySelector(".settings-screen")).toBeNull());
    window.history.forward();
    await waitFor(() => expect(screen.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible());
    expect(position()).toBe(start + 1);
  });
  it("shows independently scrolling directory and page at desktop and tablet widths", async () => {
    await page.viewport(1200, 800);
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    for (const width of [901, 1024, 1100, 1101, 1440]) {
      await page.viewport(width, 800);
      expect(document.querySelectorAll(".settings-content")).toHaveLength(1);
      expect(screen.getByRole("navigation", { name: "Settings" })).toBeVisible();
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    }
  });
  it("establishes one owned entry on desktop-to-phone resize", async () => {
    await page.viewport(1200, 800);
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    const before = position();
    await page.viewport(390, 844);
    await waitFor(() => expect(position()).toBe(before + 1));
    expect(screen.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
    window.history.back();
    await waitFor(() => expect(document.querySelector(".settings-screen")).toBeNull());
  });
  it("keeps a replaced settings marker owned at its new URL (N21)", async () => {
    await page.viewport(390, 844);
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    const url = "/agents/atlas/cron/fictional";
    window.history.replaceState(routeWriteState(window.history.state, url, "replace"), "", url);
    expect(window.history.state.monoAgentMobileNavigation.href).toBe(window.location.href);
    window.history.back();
    await waitFor(() => expect(document.querySelector(".settings-screen")).toBeNull());
  });
  it("keeps the project entry beneath settings when the screen remounts (N22)", async () => {
    await page.viewport(390, 844);
    const view = render(<App />);
    storeMock.openProjectId = "fictional-project";
    view.rerender(<App />);
    await waitFor(() => expect(window.history.state.monoAgentMobileNavigation.surface).toBe("project"));
    const projectPosition = position();
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    const settingsPosition = position();
    expect(settingsPosition).toBe(projectPosition + 1);
    view.unmount();
    render(<App />);
    expect(position()).toBe(settingsPosition);
    expect(screen.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
    window.history.back();
    await waitFor(() => expect(position()).toBe(projectPosition));
    expect(window.history.state.monoAgentMobileNavigation.surface).toBe("project");
  });
  it("never closes by copied depth after a phone-to-desktop route push (N18/N19)", async () => {
    await page.viewport(390, 844);
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    await page.viewport(1200, 800);
    await waitFor(() => expect(screen.getByRole("button", { name: "Close settings" })).toBeVisible());
    const url = "/agents/atlas/cron/fictional";
    window.history.pushState(routeWriteState(window.history.state, url, "push"), "", url);
    const index = position();
    fireEvent.click(screen.getByRole("button", { name: "Close settings" }));
    expect(position()).toBe(index);
    expect(window.history.state.monoAgentMobileNavigation.surface).toBe("conversation");
    window.history.back();
    await waitFor(() => expect(screen.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible());
    window.history.forward();
    await waitFor(() => expect(position()).toBe(index));
    expect(screen.queryByRole("button", { name: "Close settings" })).toBeNull();
  });
  it("keeps a covered phone conversation unread until the conversation is visible (A8)", async () => {
    await page.viewport(390, 844);
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    await waitFor(() => expect(storeMock.setConversationVisible).toHaveBeenLastCalledWith(false));
    window.history.back();
    await waitFor(() => expect(document.querySelector(".settings-screen")).toBeNull());
    expect(storeMock.setConversationVisible).toHaveBeenLastCalledWith(false);
    fireEvent.click(screen.getByRole("button", { name: "Open a conversation" }));
    await waitFor(() => expect(storeMock.setConversationVisible).toHaveBeenLastCalledWith(true));
  });
  it("closes a Subagents profile sheet and the add-model sheet with phone Back before leaving the page, keeping its draft and focus", async () => {
    await page.viewport(390, 844);
    const { SETTINGS_V2_FIELDS, SETTINGS_V2_FIELD_IDS } = await import("../../../channel-operator/src/agent-settings-v2.js");
    const process = { pid: 42, startedAt: "2030-01-02T12:00:00.000Z" };
    vi.spyOn(api, "agentSettingsV2").mockImplementation(async (_source, group) => ({ version: 2, process, revision: "a".repeat(64), group, undo: "missing",
      fields: SETTINGS_V2_FIELD_IDS.filter((id) => SETTINGS_V2_FIELDS[id][0] === group).map((id) => ({ id, saved: id === "subagents.enabled" ? { state: "value" as const, value: true }
        : id === "subagents.profiles" ? { state: "value" as const, value: [{ handle: "1".repeat(64), cells: { name: "reviewer", description: "Checks a fictional draft.", prompt: { bytes: 40, digest: "d".repeat(12) }, models: "all" } }] }
        : { state: "unset" as const } })),
      knownTools: ["Read", "Grep"], callableTools: ["Read"], toolEvidence: "policy" as const, peers: [], mcpServers: [], ...(group === "delegation" ? { subagents: 2 as const } : {}),
      ...(group === "helpers" ? { background: { support: "supported" as const, defaults: { maxActivePerConversation: 4, maxConcurrent: 8 }, caps: { maxActivePerConversation: 8, maxConcurrent: 32 }, loaded: { state: "unknown" as const } } } : {}) }));
    storeMock.selectedAgent = agent("atlas", { label: "Atlas", restart: { supported: true }, status: "online", agentSettingsV2Groups: ["delegation", "tools"], agentSettingsV2Helpers: true }) as never;
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    fireEvent.click(document.querySelector<HTMLElement>('[data-settings-leaf="subagents"]')!);
    await screen.findByRole("heading", { name: "Profiles" });
    const leafPosition = position();
    fireEvent.click(screen.getByRole("button", { name: /^reviewer/u }));
    const dialog = await screen.findByRole("dialog", { name: "reviewer" });
    expect(position()).toBe(leafPosition + 1);
    fireEvent.change(within(dialog).getByLabelText("When to use"), { target: { value: "Checks a fictional draft twice." } });
    window.history.back();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(position()).toBe(leafPosition);
    expect(screen.getByRole("heading", { name: "Subagents", level: 1 })).toBeVisible();
    await waitFor(() => expect(screen.getByRole("button", { name: /^reviewer/u })).toHaveFocus());
    expect(screen.getByRole("button", { name: /^reviewer/u })).toHaveTextContent("Edited");
    // Done also returns through history, not past the page.
    fireEvent.click(screen.getByRole("button", { name: /^reviewer/u }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "reviewer" })).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(position()).toBe(leafPosition));
    expect(screen.getByRole("heading", { name: "Subagents", level: 1 })).toBeVisible();
    // Adding an approved model is a sheet of its own: Back closes it, and Cancel also returns through history.
    document.getElementById("subagents-models")!.closest("details")!.open = true;
    fireEvent.click(await screen.findByRole("button", { name: "Add approved model" }));
    await screen.findByRole("dialog", { name: "Add approved model" });
    expect(position()).toBe(leafPosition + 1);
    window.history.back();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(position()).toBe(leafPosition);
    fireEvent.click(screen.getByRole("button", { name: "Add approved model" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Add approved model" })).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(position()).toBe(leafPosition));
    // The next Back leaves the page.
    window.history.back();
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Profiles" })).toBeNull());
  });
  it("closes in one Back and restores the page with Forward", async () => {
    await page.viewport(390, 844);
    const start = position();
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Settings", level: 1 }));
    window.history.back();
    await waitFor(() => expect(position()).toBe(start));
    expect(document.querySelector(".settings-screen")).toBeNull();
    window.history.forward();
    await waitFor(() => expect(screen.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible());
    expect(position()).toBe(start + 1);
  });
  it("closes with Escape and right swipe in one step", async () => {
    await page.viewport(390, 844);
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(document.querySelector(".settings-screen")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    const scroll = document.querySelector(".settings-directory-scroll")!;
    const startTouch = new Touch({ identifier: 1, target: scroll, clientX: 20, clientY: 250 });
    const endTouch = new Touch({ identifier: 1, target: scroll, clientX: 200, clientY: 251 });
    fireEvent.touchStart(scroll, { touches: [startTouch] });
    fireEvent.touchEnd(scroll, { touches: [], changedTouches: [endTouch] });
    await waitFor(() => expect(document.querySelector(".settings-screen")).toBeNull());
  });
  it("restores a detail on remount without adding an entry (N5)", async () => {
    await page.viewport(390, 844);
    const view = render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    const detail = position();
    view.unmount();
    render(<App />);
    expect(position()).toBe(detail);
    expect(screen.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
    window.history.back();
    await waitFor(() => expect(position()).toBe(detail - 1));
  });
  it("normalizes a phone cold link to one owned section entry", async () => {
    await page.viewport(390, 844);
    window.history.replaceState(null, "", "/?settings=providers");
    const start = position();
    render(<App />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Providers", level: 1 })).toBeVisible());
    expect(position()).toBe(start + 1);
    expect(window.history.state.monoAgentMobileNavigation.section).toBe("providers");
    expect(location.search).toBe("");
    window.history.back();
    await waitFor(() => expect(document.querySelector(".settings-screen")).toBeNull());
    window.history.forward();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Providers" })));
  });
  it("does not shift the targeted Restart section when capability cards arrive late", async () => {
    await page.viewport(390, 844);
    let release!: (snapshot: typeof capabilitySnapshot) => void;
    const read = vi.spyOn(api, "capabilitySetup").mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    storeMock.selectedAgent = agent("atlas", { label: "Atlas", restart: { supported: true }, supportsCapabilitySetup: true }) as never;
    window.history.replaceState(null, "", "/?settings=capabilities");
    try {
      render(<App />);
      await waitFor(() => expect(read).toHaveBeenCalled());
      window.dispatchEvent(new CustomEvent("mono-agent:agent-settings", { detail: { section: "agent" } }));
      const restart = await screen.findByRole("heading", { name: "Restart & status" });
      await waitFor(() => expect(document.activeElement).toBe(restart));
      const top = restart.getBoundingClientRect().top;
      release(capabilitySnapshot);
      await new Promise(resolve => setTimeout(resolve, 220));
      expect(Math.abs(restart.getBoundingClientRect().top - top)).toBeLessThan(2);
      expect(document.activeElement).toBe(restart);
      expect(screen.queryByRole("heading", { name: "Identity & models" })).toBeNull();
    } finally { read.mockRestore(); }
  });
  it("opens the Capabilities cold link with owned mobile history and keyboard focus", async () => {
    await page.viewport(390, 844);
    window.history.replaceState(null, "", "/?settings=capabilities");
    const start = position();
    render(<App />);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Capabilities" })));
    expect(position()).toBe(start + 1);
    expect(screen.getByText(/doesn't report capabilities/)).toBeVisible();
    window.history.back();
    await waitFor(() => expect(document.querySelector(".settings-screen")).toBeNull());
  });
  it("opens a desktop cold link without pushing and removes its URL parameter (N15)", async () => {
    await page.viewport(1200, 800);
    window.history.replaceState(null, "", "/?settings=providers");
    const start = position();
    const view = render(<App />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Providers", level: 1 })).toBeVisible());
    expect(position()).toBe(start);
    expect(location.search).toBe("");
    view.unmount();
    render(<App />);
    expect(screen.queryByRole("button", { name: "Close settings" })).toBeNull();
  });
  it("pops both owned entries on a phone-to-desktop close and does not reopen on Back (N17)", async () => {
    await page.viewport(390, 844);
    const start = position();
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    expect(position()).toBe(start + 1);
    await page.viewport(1200, 800);
    await waitFor(() => expect(screen.getByRole("button", { name: "Close settings" })).toBeVisible());
    fireEvent.click(screen.getByRole("button", { name: "Close settings" }));
    await waitFor(() => expect(position()).toBe(start));
    expect(screen.queryByRole("button", { name: "Close settings" })).toBeNull();
    expect(window.history.state.monoAgentMobileNavigation.surface).toBe("dashboard");
  });

  it("opens a cron-route cold link once and preserves the cron entry beneath settings", async () => {
    await page.viewport(390, 844);
    window.history.replaceState(null, "", "/agents/atlas/cron/garden-daily?settings=agent");
    const start = position();
    render(<App />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Restart & status", level: 1 })).toBeVisible());
    expect(position()).toBe(start + 2);
    expect(location.search).toBe("");
    window.history.back();
    await waitFor(() => expect(position()).toBe(start + 1));
    expect(window.history.state.monoAgentMobileNavigation.surface).toBe("conversation");
    window.history.back();
    await waitFor(() => expect(position()).toBe(start));
    expect(window.history.state.monoAgentMobileNavigation.surface).toBe("dashboard");
  });
  it("a plain notification leaves settings on the back stack without copying its marker (N9)", async () => {
    await page.viewport(390, 844);
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    const detail = position();
    window.dispatchEvent(new Event("mono-agent:open-conversation"));
    await waitFor(() => expect(position()).toBe(detail + 1));
    expect(window.history.state.monoAgentMobileNavigation.surface).toBe("conversation");
    expect(screen.queryByRole("heading", { name: "Settings", level: 1 })).toBeNull();
    window.history.back();
    await waitFor(() => expect(position()).toBe(detail));
    expect(screen.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
  });
  it("a cron notification reuses the route writer's conversation entry without duplicating it (N10)", async () => {
    await page.viewport(390, 844);
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    const detail = position();
    const url = "/agents/atlas/cron/garden-daily";
    window.history.pushState(routeWriteState(window.history.state, url, "push"), "", url);
    expect(window.history.state.monoAgentMobileNavigation.surface).toBe("conversation");
    window.dispatchEvent(new Event("mono-agent:open-conversation"));
    expect(position()).toBe(detail + 1);
    window.history.back();
    await waitFor(() => expect(position()).toBe(detail));
    expect(screen.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
  });
  it("shows one source-owned error toast when pinning fails and reverts the switch (A17a)", async () => {
    await page.viewport(1200, 800);
    storeMock.setAgentPinned.mockRejectedValueOnce(new Error("Example pin unavailable"));
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    const pin = screen.getByRole("button", { name: "Pin Atlas first" });
    fireEvent.click(pin);
    await waitFor(() => expect(storeMock.setAgentPinned).toHaveBeenCalledExactlyOnceWith("atlas", true, { localFeedback: true }));
    await waitFor(() => expect(document.querySelector(".toast")).toHaveTextContent("Could not pin Atlas."));
    expect(document.querySelectorAll(".toast")).toHaveLength(1);
    expect(pin).toHaveAttribute("aria-pressed", "false");
  });
  it("reports a late pin refusal after switching the Settings agent", async () => {
    await page.viewport(1000, 900);
    const atlas = agent("atlas", { label: "Atlas" });
    const grove = agent("grove", { label: "Grove", status: "offline" });
    storeMock.agents = [atlas, grove] as never;
    storeMock.selectedAgent = atlas as never;
    let rejectPin!: (error: Error) => void;
    storeMock.setAgentPinned.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectPin = reject; }));
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    fireEvent.click(screen.getByRole("button", { name: "Pin Atlas first" }));
    await waitFor(() => expect(storeMock.setAgentPinned).toHaveBeenCalledExactlyOnceWith("atlas", true, { localFeedback: true }));
    await chooseSettingsAgent("Grove, offline");
    const grovePicker = screen.getByRole("button", { name: "Settings agent: Grove, offline" });
    expect(grovePicker).toHaveAttribute("title", "Grove is offline");
    expect(grovePicker.querySelector(".chat-status i")).toBeVisible();
    expect(grovePicker.querySelector(".chat-status span")).not.toBeVisible();
    const grovePin = screen.getByRole("button", { name: "Pin Grove first" });
    rejectPin(new Error("Example pin unavailable"));
    await waitFor(() => {
      const toasts = document.querySelectorAll(".toast");
      expect(toasts).toHaveLength(1);
      expect(toasts[0]).toHaveTextContent("Could not pin Atlas.");
    });
    expect(screen.getByRole("status")).toHaveTextContent("Could not pin Atlas.");
    expect(grovePin).toHaveAttribute("aria-pressed", "false");
    expect(storeMock.selectedAgent).toBe(atlas);
  });
  it("restores focus to the Dashboard when a palette invoker unmounts (A18)", async () => {
    await page.viewport(1200, 800);
    render(<App />);
    window.dispatchEvent(new Event("mono-agent:command"));
    fireEvent.click(await screen.findByRole("option", { name: /Agent settings · Atlas/ }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Close settings" })).toBeVisible());
    fireEvent.click(screen.getByRole("button", { name: "Close settings" }));
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector(".dashboard-panel")));
  });
  it("does not treat a swipe in the model picker as a settings-back gesture (A18)", async () => {
    await page.viewport(390, 844);
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    fireEvent.click(screen.getByRole("button", { name: "New conversations" }));
    fireEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
    const picker = await waitFor(() => {
      const element = document.querySelector('[data-slot="model-selector-content"]');
      expect(element).not.toBeNull();
      return element!;
    });
    const start = position();
    fireEvent.touchStart(picker, { touches: [new Touch({ identifier: 1, target: picker, clientX: 20, clientY: 250 })] });
    fireEvent.touchEnd(picker, { touches: [], changedTouches: [new Touch({ identifier: 1, target: picker, clientX: 210, clientY: 251 })] });
    expect(position()).toBe(start);
    expect(screen.getByRole("heading", { name: "New conversations", level: 1 })).toBeVisible();
  });
  it("opens from the palette over a phone conversation and returns to it with Back (N8)", async () => {
    await page.viewport(390, 844);
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Open a conversation" }));
    const conversation = position();
    window.dispatchEvent(new Event("mono-agent:command"));
    fireEvent.click(await screen.findByRole("option", { name: /Agent settings · Atlas/ }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible());
    expect(position()).toBe(conversation + 1);
    window.history.back();
    await waitFor(() => expect(position()).toBe(conversation));
    expect(document.querySelector(".settings-screen")).toBeNull();
    expect(window.history.state.monoAgentMobileNavigation.surface).toBe("conversation");
    window.history.back();
    await waitFor(() => expect(position()).toBe(conversation - 1));
    expect(window.history.state.monoAgentMobileNavigation.surface).toBe("dashboard");
  });
  it("closes desktop settings on a store route pop (N12)", async () => {
    await page.viewport(1200, 800);
    window.history.pushState({ preceding: true }, "", "/?earlier=1");
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    expect(screen.getByRole("button", { name: "Close settings" })).toBeVisible();
    window.history.back();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Close settings" })).toBeNull());
  });
  it.each(["Open a conversation", "Open a running card", "Open an automation", "New conversation"])("closes before %s shows and focuses the desktop conversation (N14)", async (destination) => {
    await page.viewport(1200, 800);
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    fireEvent.click(screen.getByRole("button", { name: destination }));
    expect(screen.queryByRole("button", { name: "Close settings" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector(".chat-region")));
  });
  it("only unwinds owned settings depth, not an unrelated earlier entry (N17)", async () => {
    await page.viewport(390, 844);
    window.history.pushState({ preceding: true }, "", "/?earlier=1");
    const original = position();
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    await page.viewport(1200, 800);
    await waitFor(() => expect(screen.getByRole("button", { name: "Close settings" })).toBeVisible());
    fireEvent.click(screen.getByRole("button", { name: "Close settings" }));
    await waitFor(() => expect(position()).toBe(original));
    expect(window.location.search).toBe("?earlier=1");
    window.history.back();
    await waitFor(() => expect(position()).toBe(original - 1));
    expect(screen.queryByRole("button", { name: "Close settings" })).toBeNull();
  });
  it("restores a project entry through breakpoint changes and Forward", async () => {
    await page.viewport(390, 844);
    const view = render(<App />);
    storeMock.openProjectId = "fictional-project";
    view.rerender(<App />);
    await waitFor(() => expect(window.history.state.monoAgentMobileNavigation.surface).toBe("project"));
    const project = position();
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    await page.viewport(1200, 800);
    await waitFor(() => expect(screen.getByRole("button", { name: "Close settings" })).toBeVisible());
    await page.viewport(390, 844);
    expect(position()).toBe(project + 1);
    window.history.back();
    await waitFor(() => expect(position()).toBe(project));
    expect(window.history.state.monoAgentMobileNavigation.surface).toBe("project");
    window.history.forward();
    await waitFor(() => expect(position()).toBe(project + 1));
    expect(screen.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
  });

  it("targets an open section without adding history and restores the latest section on Forward", async () => {
    await page.viewport(390, 844);
    render(<App />);
    const start = position();
    window.dispatchEvent(new CustomEvent("mono-agent:agent-settings", { detail: { section: "providers" } }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Providers" })));
    expect(position()).toBe(start + 1);
    expect(window.history.state.monoAgentMobileNavigation.section).toBe("providers");
    window.dispatchEvent(new CustomEvent("mono-agent:agent-settings", { detail: { section: "agent" } }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Restart & status" })));
    expect(position()).toBe(start + 1);
    window.history.back();
    await waitFor(() => expect(document.querySelector(".settings-screen")).toBeNull());
    window.history.forward();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Restart & status" })));
    expect(window.history.state.monoAgentMobileNavigation.section).toBe("agent");
  });
  it("repeats the same section intent after a user scrolls away without pushing history", async () => {
    await page.viewport(390, 844);
    storeMock.selectedAgent = agent("atlas", { label: "Atlas", supportsProviderAuth: true }) as never;
    const read = vi.spyOn(api, "providerAuthStatus").mockResolvedValue({ schema: "mono-agent.provider-auth.v1", generatedAt: new Date().toISOString(), providers:
      Array.from({ length: 18 }, (_, i) => ({ providerId: `mock-${i}`, label: `Synthetic provider ${i}`, state: "missing", verification: "not_verified", methods: [], usages: [] })) });
    try {
      render(<App />);
      const start = position();
      const request = () => window.dispatchEvent(new CustomEvent("mono-agent:agent-settings", { detail: { section: "providers" } }));
      request();
      const target = await screen.findByRole("heading", { name: "Providers" });
      await waitFor(() => expect(document.activeElement).toBe(target));
      await screen.findByText("Synthetic provider 17");
      const scroller = document.querySelector<HTMLElement>(".settings-content")!;
      scroller.scrollTop = 320;
      fireEvent.wheel(scroller, { deltaY: 320 });
      expect(scroller.scrollTop).toBeGreaterThan(0);
      screen.getByRole("button", { name: "Back from settings" }).focus({ preventScroll: true });
      request();
      await waitFor(() => expect(document.activeElement).toBe(target));
      expect(scroller.scrollTop).toBe(0);
      expect(position()).toBe(start + 1);
      expect(window.history.state.monoAgentMobileNavigation.section).toBe("providers");
    } finally { read.mockRestore(); }
  });
  it("closes legacy depth-two entries without reopening the old index", async () => {
    await page.viewport(390, 844);
    render(<App />);
    const start = position();
    window.history.pushState({ monoAgentMobileNavigation: { version: 1, surface: "settings", section: null, depth: 1, href: location.href } }, "", location.href);
    window.history.pushState({ monoAgentMobileNavigation: { version: 1, surface: "settings", section: "agent", depth: 2, href: location.href } }, "", location.href);
    window.dispatchEvent(new PopStateEvent("popstate", { state: window.history.state }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Restart & status", level: 1 })).toBeVisible());
    fireEvent.click(screen.getByRole("button", { name: "Back from settings" }));
    await waitFor(() => expect(position()).toBe(start));
    expect(document.querySelector(".settings-screen")).toBeNull();
  });
  it("keeps long identity and Pin usable at 320px with 125% text", async () => {
    await page.viewport(320, 720);
    document.documentElement.style.fontSize = "125%";
    storeMock.selectedAgent = agent("atlas", { label: "An extraordinarily long fictional assistant identity across the room", restart: { supported: true } }) as never;
    try {
      render(<App />);
      fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
      expect(screen.getByText(/An extraordinarily long fictional/, { selector: ".settings-agent-switch-name" })).toBeVisible();
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(320);
      expect(screen.getByRole("button", { name: /Pin An extraordinarily long/ }).getBoundingClientRect().bottom).toBeLessThan(720);
    } finally { document.documentElement.style.fontSize = ""; }
  });

});

it("opens the usage settings handoff without mounting the live provider owner", async () => {
  const { usageAnalyticsFixture } = await import("./test/usage-analytics-fixtures");
  const fixture = usageAnalyticsFixture();
  await page.viewport(390, 844);
  window.history.replaceState(null, "", "/?agent=atlas&settings=usage");
  storeMock.selectedAgent = agent("atlas", { supportsProviderUsage: true, supportsProviderUsageHistory: true }) as never;
  const local = vi.spyOn(api, "usageAnalytics").mockResolvedValue({ ...fixture.data, sourceId: "atlas" });
  const history = vi.spyOn(api, "providerUsageHistory").mockResolvedValue(fixture.history);
  const vendor = vi.spyOn(api, "providerUsage").mockResolvedValue({ schema: "mono-agent.provider-usage.v1", providers: [] });
  try {
    render(<App />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Usage analytics" })).toBeVisible());
    await waitFor(() => expect(local).toHaveBeenCalledTimes(1));
    expect(history).toHaveBeenCalledTimes(1); expect(vendor).not.toHaveBeenCalled();
    expect(document.querySelector('[data-modal-surface="settings"]')).not.toBeNull();
    expect(document.querySelectorAll(".settings-content")).toHaveLength(1);
  } finally { local.mockRestore(); history.mockRestore(); vendor.mockRestore(); }
});

it.each(["conversation", "project"] as const)("returns from an analytics %s destination to Usage analytics on mobile Back", async destination => {
  const { usageAnalyticsFixture } = await import("./test/usage-analytics-fixtures");
  const fixture = usageAnalyticsFixture();
  await page.viewport(390, 844);
  const local = vi.spyOn(api, "usageAnalytics").mockResolvedValue({ ...fixture.data, sourceId: "atlas" });
  const view = render(<App />);
  try {
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    fireEvent.click(screen.getByRole("button", { name: "Usage analytics" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Top conversations" })).toBeVisible());
    expect(window.history.state.monoAgentMobileNavigation.section).toBe("usage");
    const usagePosition = position();
    if (destination === "project") {
      fireEvent.click(screen.getByRole("button", { name: "Seed catalog" }));
      storeMock.openProjectId = "fictional-project"; view.rerender(<App />);
    } else fireEvent.click(screen.getByRole("link", { name: "Garden planning" }));
    await waitFor(() => expect(position()).toBe(usagePosition + 1));
    expect(window.history.state.monoAgentMobileNavigation.surface).toBe(destination);
    window.history.back();
    await waitFor(() => expect(screen.getByRole("heading", { name: "Usage analytics" })).toBeVisible());
    expect(position()).toBe(usagePosition);
    expect(window.history.state.monoAgentMobileNavigation.section).toBe("usage");
  } finally { local.mockRestore(); }
});

it("opens another agent's conversation from Time tracking and returns there on mobile Back", async () => {
  await page.viewport(390, 844);
  window.history.replaceState(null, "", "/?settings=time-tracking");
  const at = new Date().toISOString();
  const tracking = { state: "on" as const, epoch: "0b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8", since: at, retentionDays: 90 as const, hasHistory: true, serverTime: at };
  const read = vi.spyOn(api, "consoleTimeTracking").mockResolvedValue(tracking);
  const reports = vi.spyOn(api, "consoleTimeReport").mockImplementation(async (query) => ({
    schema: "mono-agent.console-time.v1", computedAt: at, timeZone: query.timeZone!, startDate: query.date!, endDate: query.date!, from: at, to: at,
    estimate: { idleCapSeconds: 120, slotSeconds: 5, attention: "visible-focused-input" }, tracking, retainedFrom: at, partialRange: false,
    scope: query.threadId ? { kind: "conversation", threadId: query.threadId, sourceId: "juniper", projectId: null, title: "Quarterly review draft", archived: false } : { kind: "console" },
    totals: query.threadId ? { seconds: 600, conversationSeconds: 600 } : { seconds: 900, conversationSeconds: 600, otherSeconds: 300 },
    days: [{ date: query.date!, start: at, end: at, seconds: query.threadId ? 600 : 900, conversationSeconds: 600, ...(query.threadId ? {} : { otherSeconds: 300 }) }],
    agents: query.threadId ? [] : [{ sourceId: "juniper", label: "Juniper", seconds: 600, unassignedSeconds: 600 }], projects: [],
    conversations: query.threadId ? [] : [{ threadId: "juniper-review", sourceId: "juniper", projectId: null, title: "Quarterly review draft", archived: false, seconds: 600 }],
    devices: [], unattributedDeviceSeconds: 0,
    omitted: { agents: { count: 0, seconds: 0 }, projects: { count: 0, seconds: 0 }, conversations: { count: 0, seconds: 0 }, devices: { count: 0, seconds: 0 } },
  }));
  try {
    render(<App />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Time tracking", level: 1 })).toBeVisible());
    fireEvent.click(await screen.findByRole("button", { name: /Quarterly review draft/u }));
    fireEvent.click(await screen.findByRole("button", { name: "Open conversation" }));
    expect(storeMock.selectThread).toHaveBeenCalledWith("juniper-review");
    await waitFor(() => expect(window.history.state.monoAgentMobileNavigation.surface).toBe("conversation"));
    window.history.back();
    await waitFor(() => expect(screen.getByRole("heading", { name: "Time tracking", level: 1 })).toBeVisible());
    expect(window.history.state.monoAgentMobileNavigation.section).toBe("time-tracking");
    expect(read).toHaveBeenCalled();
  } finally { read.mockRestore(); reports.mockRestore(); }
});

describe("console Updates navigation", () => {
  const readyView = async () => {
    const { upToDate, view } = await import("./test/host-update-fixtures");
    return view(upToDate);
  };

  it("opens the ?settings=updates deep link without any selected agent", async () => {
    await page.viewport(390, 844);
    storeMock.selectedAgent = null;
    window.history.replaceState(null, "", "/?settings=updates");
    const read = vi.spyOn(api, "hostUpdate").mockResolvedValue(await readyView());
    try {
      render(<App />);
      await waitFor(() => expect(screen.getByRole("heading", { name: "Updates", level: 1 })).toBeVisible());
      expect(await screen.findByRole("heading", { name: "Up to date" })).toBeVisible();
      expect(read).toHaveBeenCalled();
    } finally { read.mockRestore(); }
  });

  it("keeps Updates on mobile Back/Forward and restores focus when closed on desktop", async () => {
    const read = vi.spyOn(api, "hostUpdate").mockResolvedValue(await readyView());
    try {
      await page.viewport(390, 844);
      const view = render(<App />);
      fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
      fireEvent.click(screen.getByRole("button", { name: /Console Shared by all agents/, expanded: false }));
      fireEvent.click(await screen.findByRole("button", { name: "Updates" }));
      await waitFor(() => expect(screen.getByRole("heading", { name: "Updates", level: 1 })).toBeVisible());
      await waitFor(() => expect(window.history.state.monoAgentMobileNavigation.section).toBe("updates"));
      const updatesPosition = position();
      window.history.back();
      await waitFor(() => expect(screen.queryByRole("heading", { name: "Updates", level: 1 })).toBeNull());
      window.history.forward();
      await waitFor(() => expect(screen.getByRole("heading", { name: "Updates", level: 1 })).toBeVisible());
      expect(position()).toBe(updatesPosition);
      view.unmount();

      window.history.replaceState(null, "", "/");
      await page.viewport(1280, 900);
      render(<App />);
      const gear = screen.getByRole("button", { name: "Agent settings gear" });
      gear.focus();
      fireEvent.click(gear);
      fireEvent.click(screen.getByRole("button", { name: /Console Shared by all agents/, expanded: false }));
      fireEvent.click(await screen.findByRole("button", { name: "Updates" }));
      await waitFor(() => expect(screen.getByRole("heading", { name: "Updates", level: 1 })).toBeVisible());
      fireEvent.click(screen.getByRole("button", { name: "Close settings" }));
      await waitFor(() => expect(document.activeElement).toBe(gear));
    } finally { read.mockRestore(); }
  });
});

it("restores focus to a visible, non-inert target after palette-opened Updates closes over a phone conversation", async () => {
  const { upToDate, view } = await import("./test/host-update-fixtures");
  const read = vi.spyOn(api, "hostUpdate").mockResolvedValue(view(upToDate));
  try {
    await page.viewport(390, 844);
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Open a conversation" }));
    const conversation = position();
    window.dispatchEvent(new Event("mono-agent:command"));
    fireEvent.click(await screen.findByRole("option", { name: "Settings: Updates" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Updates", level: 1 })).toBeVisible());
    fireEvent.click(screen.getByRole("button", { name: "Back from settings" }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Updates", level: 1 })).toBeNull());
    // Close hides the workspace immediately; let the async pop finish before
    // this test leaves the shared browser history to the next case.
    await waitFor(() => expect(position()).toBe(conversation));
    await waitFor(() => {
      const focused = document.activeElement as HTMLElement | null;
      expect(focused).not.toBeNull();
      expect(focused).not.toBe(document.body);
      expect(focused!.getClientRects().length).toBeGreaterThan(0);
      expect(focused!.closest("[inert]")).toBeNull();
    });
  } finally { read.mockRestore(); }
});

it("drills from the mobile directory, replaces sibling leaves and restores the invoking row", async () => {
  await page.viewport(390, 844);
  render(<App />);
  const start = position();
  fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
  const scroller = document.querySelector<HTMLElement>(".settings-directory-scroll")!;
  scroller.style.maxHeight = "200px";
  scroller.scrollTop = 90;
  const offset = scroller.scrollTop;
  expect(offset).toBeGreaterThan(0);
  const providers = screen.getByRole("button", { name: "Providers" });
  fireEvent.click(providers);
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Providers" }));
  expect(position()).toBe(start + 2);
  expect(window.history.state.monoAgentMobileNavigation).toMatchObject({ depth: 2, directoryChild: true });
  expect(screen.queryByRole("navigation", { name: "Settings" })).toBeNull();
  window.dispatchEvent(new CustomEvent("mono-agent:agent-settings", { detail: { section: "agent" } }));
  expect(await screen.findByRole("heading", { name: "Restart & status" })).toBeVisible();
  expect(position()).toBe(start + 2);
  fireEvent.click(screen.getByRole("button", { name: "Back to settings" }));
  await waitFor(() => expect(document.activeElement).toBe(providers));
  expect(scroller.scrollTop).toBe(offset);
  expect(position()).toBe(start + 1);
  window.history.forward();
  await waitFor(() => expect(screen.getByRole("heading", { name: "Restart & status" })).toBeVisible());
});

it("replaces a direct mobile leaf with All settings, without adding a Back step", async () => {
  await page.viewport(390, 844);
  window.history.replaceState(null, "", "/?settings=providers");
  const origin = position();
  render(<App />);
  fireEvent.click(screen.getByRole("button", { name: "All settings" }));
  expect(screen.getByRole("heading", { name: "Settings" })).toBeVisible();
  expect(position()).toBe(origin + 1);
  fireEvent.click(screen.getByRole("button", { name: "Back from settings" }));
  await waitFor(() => expect(position()).toBe(origin));
});


it("uses the same qualified agent for analytics identity, refresh and confirmed clear", async () => {
  const { usageAnalyticsFixture } = await import("./test/usage-analytics-fixtures");
  const fixture = usageAnalyticsFixture();
  const atlas = agent("atlas", { label: "Atlas", supportsProviderUsageHistory: true, supportsProviderUsageHistoryClear: true, supportsProviderUsageRefresh: true });
  const grove = agent("grove", { label: "Grove", supportsProviderUsageHistory: true, supportsProviderUsageHistoryClear: true });
  storeMock.agents = [atlas, grove] as never;
  storeMock.selectedAgent = atlas as never;
  window.history.replaceState(null, "", "/?agent=atlas&settings=usage");
  await page.viewport(1440, 900);
  const local = vi.spyOn(api, "usageAnalytics").mockResolvedValue(fixture.data);
  const history = vi.spyOn(api, "providerUsageHistory").mockResolvedValue(fixture.history);
  const refresh = vi.spyOn(api, "refreshProviderUsage").mockResolvedValue({ schema: "mono-agent.provider-usage.v1", providers: [] });
  const clear = vi.spyOn(api, "clearProviderUsageHistory").mockResolvedValue({});
  try {
    const view = render(<App />);
    storeMock.selectedAgent = grove as never;
    view.rerender(<App />);
    expect(document.querySelector(".settings-page .eyebrow")?.textContent).toBe("Agent · Atlas");
    await waitFor(() => expect(history).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Refresh usage" }));
    await waitFor(() => expect(refresh).toHaveBeenCalledWith("atlas", expect.any(AbortSignal)));
    const button = screen.getByRole("button", { name: "Clear quota history" });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    expect(await screen.findByRole("dialog", { name: "Clear quota history for Atlas?" })).toBeVisible();
    expect(clear).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm clear" }));
    await waitFor(() => expect(clear).toHaveBeenCalledWith("atlas", expect.any(AbortSignal)));
    storeMock.agents = [grove] as never;
    view.rerender(<App />);
    const settingsPage = screen.getByRole("heading", { level: 1, name: "Usage analytics" }).closest<HTMLElement>(".settings-page")!;
    expect(within(settingsPage).getByText("The requested agent atlas is unavailable.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Clear quota history" })).toBeNull();
    expect(local.mock.calls.map(([id]) => id)).not.toContain("grove");
    expect(history.mock.calls.map(([id]) => id)).not.toContain("grove");
  } finally { local.mockRestore(); history.mockRestore(); refresh.mockRestore(); clear.mockRestore(); }
});

it("keeps qualified phone Capabilities on a vanished source until the user picks a replacement", async () => {
  await page.viewport(390, 844);
  const atlas = agent("atlas", { label: "Atlas", supportsCapabilitySetup: true });
  const grove = agent("grove", { label: "Grove", supportsCapabilitySetup: true });
  storeMock.agents = [atlas, grove] as never;
  storeMock.selectedAgent = atlas as never;
  window.history.replaceState(null, "", "/?agent=atlas&settings=capabilities#capability-peers");
  const setup = vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
  try {
    const view = render(<App />);
    await screen.findByRole("heading", { name: "Identity & models" });
    expect(setup).toHaveBeenCalledWith("atlas", expect.any(AbortSignal));
    await waitFor(() => expect(capabilityNode("peers")?.querySelector("summary")).toHaveFocus());
    storeMock.selectedAgent = grove as never;
    storeMock.agents = [grove] as never;
    view.rerender(<App />);
    const settingsPage = screen.getByRole("heading", { level: 1, name: "Capabilities" }).closest<HTMLElement>(".settings-page")!;
    expect(within(settingsPage).getByText("The requested agent atlas is unavailable.")).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Identity & models" })).toBeNull();
    expect(setup.mock.calls.map(([id]) => id)).not.toContain("grove");
    const unavailablePicker = screen.getByRole("button", { name: "Choose an agent" });
    expect(unavailablePicker.closest(".settings-header")).not.toBeNull();
    const leaf = position();
    unavailablePicker.focus();
    await userEvent.keyboard("{Enter}");
    const groveOption = await screen.findByRole("menuitemradio", { name: "Grove, online" });
    await waitFor(() => expect(groveOption).toHaveFocus());
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.getByRole("group", { name: "Settings agent: Grove, online" })).toHaveFocus());
    await waitFor(() => expect(setup).toHaveBeenCalledWith("grove", expect.any(AbortSignal)));
    expect(screen.getByRole("heading", { name: "Capabilities" })).toBeVisible();
    expect(position()).toBe(leaf);
    expect(capabilityNode("peers").open).toBe(false);
  } finally { setup.mockRestore(); }
});


it("keeps a capability fragment source-bound when the source changes before the first report", async () => {
  await page.viewport(390, 844);
  const atlas = agent("atlas", { label: "Atlas", supportsCapabilitySetup: true });
  const grove = agent("grove", { label: "Grove", supportsCapabilitySetup: true });
  storeMock.agents = [atlas, grove] as never;
  storeMock.selectedAgent = atlas as never;
  window.history.replaceState(null, "", "/?agent=atlas&settings=capabilities#capability-peers");
  let releaseStale!: (report: typeof capabilitySnapshot) => void;
  let releaseReturn!: (report: typeof capabilitySnapshot) => void;
  const stale = new Promise<typeof capabilitySnapshot>(resolve => { releaseStale = resolve; });
  const returnToAtlas = new Promise<typeof capabilitySnapshot>(resolve => { releaseReturn = resolve; });
  let atlasReads = 0;
  const setup = vi.spyOn(api, "capabilitySetup").mockImplementation(source => source === "atlas"
    ? (++atlasReads === 1 ? stale : returnToAtlas)
    : Promise.resolve(capabilitySnapshot));
  try {
    render(<App />);
    expect(await screen.findByText(/Reading capability status/)).toBeVisible();
    expect(setup).toHaveBeenNthCalledWith(1, "atlas", expect.any(AbortSignal));
    await chooseSettingsAgent("Grove, online");
    await screen.findByRole("heading", { name: "Identity & models" });
    expect(setup).toHaveBeenNthCalledWith(2, "grove", expect.any(AbortSignal));
    const grovePicker = screen.getByRole("button", { name: "Settings agent: Grove, online" });
    await waitFor(() => expect(grovePicker).toHaveFocus());
    expect(setup.mock.calls[0]?.[1]?.aborted).toBe(true);
    // Settle the abandoned response and flush its React updates before checking
    // that it can neither load the wrong report nor steal the active focus.
    const staleTime = "2026-01-10T12:00:00Z";
    await act(async () => { releaseStale({ ...capabilitySnapshot, observedAt: staleTime }); await stale; });
    expect(document.querySelector(".capability-report-status time")).toHaveAttribute("datetime", capabilitySnapshot.observedAt);
    expect(capabilityNode("peers").open).toBe(false);
    expect(grovePicker).toHaveFocus();
    await chooseSettingsAgent("Atlas, online");
    await waitFor(() => expect(screen.getByRole("button", { name: "Settings agent: Atlas, online" })).toHaveFocus());
    expect(setup).toHaveBeenNthCalledWith(3, "atlas", expect.any(AbortSignal));
    await act(async () => { releaseReturn(capabilitySnapshot); await returnToAtlas; });
    await waitFor(() => expect(capabilityNode("peers")?.querySelector("summary")).toHaveFocus());
  } finally { setup.mockRestore(); }
});

it.each(["direct leaf", "directory child"] as const)("opens Dashboard Automations from a phone conversation through a %s", async entry => {
  await page.viewport(390, 844);
  const atlas = agent("atlas", { label: "Atlas", supportsCapabilitySetup: true, cron: { read: true, actions: false } });
  storeMock.selectedAgent = atlas as never;
  storeMock.agents = [atlas] as never;
  const setup = vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
  try {
    render(<App />);
    const dashboard = screen.getByRole("navigation", { name: "Dashboard" });
    const dashboardPosition = position();
    fireEvent.click(screen.getByRole("button", { name: "Open a conversation" }));
    expect(screen.getByRole("button", { name: "Back to dashboard" })).toBeVisible();
    expect(dashboard).toHaveAttribute("inert");
    window.dispatchEvent(new CustomEvent("mono-agent:agent-settings", { detail: { section: entry === "direct leaf" ? "capabilities" : null } }));
    if (entry === "directory child") fireEvent.click(await screen.findByRole("button", { name: "Capabilities" }));
    expect(mobileHistoryEntry(window.history.state)).toMatchObject({ surface: "settings", depth: entry === "direct leaf" ? 1 : 2 });
    const cron = await expandCapability("cron");
    await userEvent.click(within(cron).getByRole("button", { name: "Open Automations" }));
    await waitFor(() => expect(position()).toBe(dashboardPosition));
    expect(mobileHistoryEntry(window.history.state)).toMatchObject({ surface: "dashboard" });
    await waitFor(() => expect(storeMock.setNavigationDestination).toHaveBeenCalledExactlyOnceWith("automations"));
    expect(screen.queryByRole("heading", { name: "Capabilities", level: 1 })).toBeNull();
    expect(screen.queryByRole("button", { name: "Back to dashboard" })).toBeNull();
    expect(dashboard).not.toHaveAttribute("inert");
    expect(dashboard).toHaveFocus();
  } finally { setup.mockRestore(); }
});

it("lands on Dashboard Automations when the conversation was opened from Usage analytics", async () => {
  const { usageAnalyticsFixture } = await import("./test/usage-analytics-fixtures");
  await page.viewport(390, 844);
  const atlas = agent("atlas", { label: "Atlas", supportsCapabilitySetup: true, cron: { read: true, actions: false } });
  storeMock.selectedAgent = atlas as never;
  storeMock.agents = [atlas] as never;
  const usage = vi.spyOn(api, "usageAnalytics").mockResolvedValue({ ...usageAnalyticsFixture().data, sourceId: "atlas" });
  const setup = vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
  const destination: { current: "chats" | "automations" } = { current: "chats" };
  storeMock.setNavigationDestination.mockImplementation((value: "chats" | "automations") => { destination.current = value; });
  // Match the store's independent popstate listener, deliberately registered
  // after App's listener so setting the tab inline during pop would lose it.
  const resetTabOnPop = () => { destination.current = "chats"; };
  try {
    render(<App />);
    window.addEventListener("popstate", resetTabOnPop);
    const dashboard = screen.getByRole("navigation", { name: "Dashboard" });
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    fireEvent.click(screen.getByRole("button", { name: "Usage analytics" }));
    const usagePosition = position();
    fireEvent.click(await screen.findByRole("link", { name: "Garden planning" }));
    expect(screen.getByRole("button", { name: "Back to dashboard" })).toBeVisible();
    expect(position()).toBe(usagePosition + 1);
    window.dispatchEvent(new CustomEvent("mono-agent:agent-settings", { detail: { section: "capabilities" } }));
    const cron = await expandCapability("cron");
    await userEvent.click(within(cron).getByRole("button", { name: "Open Automations" }));
    await waitFor(() => {
      expect(mobileHistoryEntry(window.history.state)).toMatchObject({ surface: "dashboard" });
      expect(destination.current).toBe("automations");
      expect(dashboard).toHaveFocus();
    });
    expect(screen.queryByRole("heading", { name: "Usage analytics", level: 1 })).toBeNull();
    expect(screen.queryByRole("button", { name: "Back to dashboard" })).toBeNull();
    expect(dashboard).not.toHaveAttribute("inert");
    window.history.back();
    await screen.findByRole("heading", { name: "Usage analytics", level: 1 });
    expect(position()).toBe(usagePosition);
  } finally {
    window.removeEventListener("popstate", resetTabOnPop);
    storeMock.setNavigationDestination.mockReset();
    usage.mockRestore(); setup.mockRestore();
  }
});

async function chooseSettingsAgent(name: string) {
  const trigger = screen.getByRole("button", { name: /^Settings agent:/ });
  if (trigger.getAttribute("aria-expanded") !== "true") fireEvent.click(trigger);
  fireEvent.click(await screen.findByRole("menuitemradio", { name }));
}

it("stores the phone settings source without pushing or changing the Dashboard, and restores it on Back and Forward", async () => {
  await page.viewport(390, 844);
  const atlas = agent("atlas", { label: "Atlas", pinned: true });
  const grove = agent("grove", { label: "Grove", status: "offline" });
  storeMock.agents = [grove, atlas] as never;
  storeMock.selectedAgent = atlas as never;
  render(<App />);
  fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
  const trigger = screen.getByRole("button", { name: "Settings agent: Atlas, online" });
  const directory = position();
  trigger.focus();
  await userEvent.keyboard("{Enter}");
  const menu = await screen.findByRole("menu");
  expect([...menu.querySelectorAll('[role="menuitemradio"]')].map(node => node.getAttribute("aria-label"))).toEqual(["Atlas, online", "Grove, offline"]);
  expect(screen.getByRole("menuitemradio", { name: "Atlas, online" })).toHaveAttribute("aria-checked", "true");
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(trigger).toHaveFocus());
  expect(screen.queryByRole("menu")).toBeNull();
  await userEvent.keyboard("{Enter}");
  const groveOption = await screen.findByRole("menuitemradio", { name: "Grove, offline" });
  await userEvent.keyboard("g");
  await waitFor(() => expect(groveOption).toHaveFocus());
  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(screen.getByRole("button", { name: "Settings agent: Grove, offline" })).toHaveFocus());
  expect(position()).toBe(directory);
  expect(window.history.state.monoAgentMobileNavigation.sourceId).toBe("grove");
  expect(storeMock.selectAgent).not.toHaveBeenCalled();
  storeMock.setAgentPinned.mockResolvedValue(undefined);
  fireEvent.click(screen.getByRole("button", { name: "Pin Grove first" }));
  await waitFor(() => expect(storeMock.setAgentPinned).toHaveBeenCalledExactlyOnceWith("grove", true, { localFeedback: true }));
  fireEvent.click(screen.getByRole("button", { name: "Providers" }));
  expect(await screen.findByText("Provider status needs a live connection")).toBeVisible();
  expect(screen.getByRole("heading", { name: "Providers" })).toBeVisible();
  window.history.back();
  await waitFor(() => expect(position()).toBe(directory));
  const nav = await screen.findByRole("navigation", { name: "Settings" });
  expect(within(nav).getByRole("button", { name: "Settings agent: Grove, offline" })).toBeVisible();
  window.history.back();
  await waitFor(() => expect(position()).toBe(directory - 1));
  await waitFor(() => expect(screen.queryByRole("heading", { name: "Settings" })).toBeNull());
  expect(storeMock.selectedAgent).toBe(atlas);
  window.history.forward();
  await waitFor(() => expect(position()).toBe(directory));
  await screen.findByRole("navigation", { name: "Settings" });
  window.history.forward();
  await screen.findByRole("heading", { name: "Providers" });
  const leafPicker = screen.getByRole("button", { name: "Settings agent: Grove, offline" });
  expect(leafPicker.closest(".settings-header")).not.toBeNull();
  const leaf = position();
  leafPicker.focus();
  await userEvent.keyboard("{Enter}");
  const atlasOption = await screen.findByRole("menuitemradio", { name: "Atlas, online" });
  await userEvent.keyboard("a");
  await waitFor(() => expect(atlasOption).toHaveFocus());
  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(screen.getByRole("button", { name: "Settings agent: Atlas, online" })).toHaveFocus());
  expect(screen.getByRole("heading", { name: "Providers" })).toBeVisible();
  expect(position()).toBe(leaf);
  expect(window.history.state.monoAgentMobileNavigation.sourceId).toBe("atlas");
  expect(storeMock.selectAgent).not.toHaveBeenCalled();
});

it("retains an Appearance edit across leaves but not across Settings visits", async () => {
  await page.viewport(1440, 900);
  render(<App />);
  const gear = screen.getByRole("button", { name: "Agent settings gear" });
  fireEvent.click(gear);
  fireEvent.click(screen.getByRole("button", { name: /Console Shared by all agents/, expanded: false }));
  fireEvent.click(screen.getByRole("button", { name: "Appearance" }));
  fireEvent.change(screen.getByRole("textbox", { name: /^Console name/ }), { target: { value: "Fern Console" } });
  expect(screen.getByRole("button", { name: "Appearance Unsaved" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "New conversations" }));
  fireEvent.click(screen.getByRole("button", { name: "Appearance Unsaved" }));
  expect(screen.getByRole("textbox", { name: /^Console name/ })).toHaveValue("Fern Console");
  fireEvent.click(screen.getByRole("button", { name: "Close settings" }));
  fireEvent.click(gear);
  fireEvent.click(screen.getByRole("button", { name: /Console Shared by all agents/, expanded: false }));
  fireEvent.click(screen.getByRole("button", { name: "Appearance" }));
  expect(screen.getByRole("textbox", { name: /^Console name/ })).toHaveValue("Garden Console");
});

it("fences simultaneous late defaults, sign-in and restart from Atlas when settings switches to Grove", async () => {
  await page.viewport(1440, 900);
  const atlas = agent("atlas", { label: "Atlas", supportsProviderAuth: true, restart: { supported: true } });
  const grove = agent("grove", { label: "Grove", restart: { supported: true } });
  storeMock.agents = [atlas, grove] as never;
  storeMock.selectedAgent = atlas as never;
  const method = { authType: "api_key", strategy: "api_key_prompt", label: "Example key", recommended: true } as const;
  const provider = { providerId: "fictional", label: "Fictional provider", state: "missing", verification: "not_verified", methods: [method], usages: [] } as const;
  const session = { schema: "mono-agent.provider-auth-session.v1", id: "atlas-auth", providerId: "fictional", authType: "api_key", strategy: "api_key_prompt", state: "awaiting_input", createdAt: "2030-01-02T00:00:00Z", updatedAt: "2030-01-02T00:00:00Z", expiresAt: "2030-01-02T00:10:00Z", prompt: { id: "prompt", type: "secret", message: "Example key" } } as const;
  const operation = { id: "atlas-restart", sourceId: "atlas", stage: "restarting", requestedAt: "2030-01-02T00:00:00Z", deadline: "2030-01-02T00:02:00Z" } as const;
  let rejectSave!: (error: Error) => void;
  let resolveAuth!: (result: typeof session) => void;
  let resolveRestart!: (result: typeof operation) => void;
  storeMock.setAgentRunDefaults.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectSave = reject; }));
  const reads = vi.spyOn(api, "providerAuthStatus").mockResolvedValue({ schema: "mono-agent.provider-auth.v1", generatedAt: "2030-01-02T00:00:00Z", providers: [provider] });
  const auth = vi.spyOn(api, "beginProviderAuth").mockImplementation(() => new Promise(resolve => { resolveAuth = resolve; }));
  const cancel = vi.spyOn(api, "cancelProviderAuth").mockResolvedValue(undefined);
  const restart = vi.spyOn(api, "requestAgentRestart").mockImplementation(() => new Promise(resolve => { resolveRestart = resolve; }));
  const poll = vi.spyOn(api, "restartStatus").mockResolvedValue(operation);
  setSettingsDraft("atlas", { model: "grove/fast", effort: "low" });
  try {
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    fireEvent.click(screen.getByRole("button", { name: /New conversations/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save for new conversations" }));
    fireEvent.click(await screen.findByRole("button", { name: "Providers Sign-in required" }));
    fireEvent.click(await screen.findByRole("button", { name: "Authenticate Fictional provider" }));
    await waitFor(() => expect(auth).toHaveBeenCalledWith("atlas", "fictional", method));
    fireEvent.click(screen.getByRole("button", { name: "Restart & status" }));
    fireEvent.click(await screen.findByRole("button", { name: "Restart Atlas" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm restart" }));
    await waitFor(() => expect(restart).toHaveBeenCalledWith("atlas"));
    await chooseSettingsAgent("Grove, online");
    expect(await screen.findByRole("button", { name: "Restart Grove" })).toBeVisible();
    resolveAuth(session); resolveRestart(operation); rejectSave(new Error("Atlas save delayed failure"));
    await waitFor(() => expect(cancel).toHaveBeenCalledWith("atlas", "atlas-auth", expect.any(AbortSignal)));
    await waitFor(() => expect(poll).toHaveBeenCalledWith("atlas", "atlas-restart", expect.any(AbortSignal)));
    expect(screen.queryByText(/Atlas save delayed failure|Restarting Atlas/)).toBeNull();
    expect(screen.queryByLabelText("Example key")).toBeNull();
    expect(storeMock.setAgentRunDefaults).toHaveBeenCalledExactlyOnceWith("atlas", "grove/fast", "low");
    expect(storeMock.selectAgent).not.toHaveBeenCalled();
    await chooseSettingsAgent("Atlas, online");
    expect(await screen.findByText("Restarting Atlas")).toBeVisible();
    expect(restart).toHaveBeenCalledTimes(1);
  } finally { discardSettingsDraft("atlas"); reads.mockRestore(); auth.mockRestore(); cancel.mockRestore(); restart.mockRestore(); poll.mockRestore(); }
});


it("clears credential fields on source change, keeps ambiguity on its source, and confirms restart on the visible agent", async () => {
  await page.viewport(1440, 900);
  const options = { supportsCapabilitySetup: true, supportsCapabilityActions: true, supportsCredentialSetup: true, restart: { supported: true } } as const;
  const atlas = agent("atlas", { ...options, label: "Atlas" });
  const grove = agent("grove", { ...options, label: "Grove" });
  storeMock.agents = [atlas, grove] as never;
  storeMock.selectedAgent = atlas as never;
  const setup = vi.spyOn(api, "capabilitySetup").mockResolvedValue({ ...capabilitySnapshot, cards: capabilitySnapshot.cards.filter(card => card.status !== "error") });
  const actions = vi.spyOn(api, "capabilityActions").mockResolvedValue(capabilityActions);
  const credentials = vi.spyOn(api, "credentials").mockResolvedValue(credentialSnapshot);
  const save = vi.spyOn(api, "saveCredentials").mockImplementation(async (sourceId, input) => {
    if (sourceId === "atlas") throw new ApiError("Unconfirmed", 502, "credential_outcome_unknown");
    return { card: input.card, process: input.process, outcome: "saved" };
  });
  const restart = vi.spyOn(api, "requestAgentRestart").mockRejectedValue(new ApiError("Synthetic refusal", 409));
  try {
    render(<App />);
    window.dispatchEvent(new CustomEvent("mono-agent:agent-settings", { detail: { section: "capabilities" } }));
    const form = async () => within(await within(await expandCapability("telegram")).findByRole("form", { name: "Save telegram credentials" }));
    fireEvent.change((await form()).getByLabelText("Bot credential"), { target: { value: "fictional-atlas-credential" } });
    await chooseSettingsAgent("Grove, online");
    expect((await form()).getByLabelText("Bot credential")).toHaveValue("");
    await chooseSettingsAgent("Atlas, online");
    expect((await form()).getByLabelText("Bot credential")).toHaveValue("");
    fireEvent.change((await form()).getByLabelText("Bot credential"), { target: { value: "fictional-atlas-credential" } });
    fireEvent.click((await form()).getByRole("button", { name: "Confirm Save credentials" }));
    await screen.findByRole("button", { name: "Capabilities Needs attention" });
    fireEvent.click(screen.getByRole("button", { name: "New conversations" }));
    const reads = credentials.mock.calls.length;
    await chooseSettingsAgent("Grove, online");
    expect(screen.queryByRole("button", { name: "Capabilities Needs attention" })).toBeNull();
    await chooseSettingsAgent("Atlas, online");
    expect(screen.getByRole("button", { name: "Capabilities Needs attention" })).toBeVisible();
    expect(credentials).toHaveBeenCalledTimes(reads);
    await chooseSettingsAgent("Grove, online");
    fireEvent.click(screen.getByRole("button", { name: "Capabilities" }));
    fireEvent.change((await form()).getByLabelText("Bot credential"), { target: { value: "fictional-grove-credential" } });
    fireEvent.click((await form()).getByRole("button", { name: "Confirm Save credentials" }));
    const apply = await screen.findByRole("button", { name: "Restart to apply…" });
    await waitFor(() => expect(apply).toBeEnabled());
    fireEvent.click(apply);
    expect(await screen.findByText("Restart Grove now?")).toBeVisible();
    expect(restart).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm restart" }));
    await waitFor(() => expect(restart).toHaveBeenCalledExactlyOnceWith("grove"));
    expect(save.mock.calls.map(([id]) => id)).toEqual(["atlas", "grove"]);
  } finally { setup.mockRestore(); actions.mockRestore(); credentials.mockRestore(); save.mockRestore(); restart.mockRestore(); }
});


it("uses only the Settings agent's catalog and retains its draft during the fetch", async () => {
  await page.viewport(1440, 900);
  const provider = { id: "localx", label: "Local X" };
  const atlas = agent("atlas", { label: "Atlas", providers: [provider] });
  const grove = agent("grove", { label: "Grove", providers: [provider] });
  storeMock.agents = [atlas, grove] as never;
  storeMock.selectedAgent = atlas as never;
  const item = (id: string, name: string) => ({ id, name, provider: "localx", providerLabel: "Local X", supportsContext1M: true as const });
  storeMock.catalogByProvider = { localx: { status: "loaded", models: [item("atlas-only", "Atlas catalog model")] } };
  storeMock.catalogBySource = { atlas: storeMock.catalogByProvider, grove: { localx: { status: "loading", models: [] } } };
  setSettingsDraft("grove", { model: "localx:grove-only", effort: "", context1M: true });
  try {
    const view = render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    await chooseSettingsAgent("Grove, online");
    fireEvent.click(screen.getByRole("button", { name: /New conversations/ }));
    expect(storeMock.ensureProviderCatalog).toHaveBeenCalledWith("localx", "grove");
    expect(storeMock.ensureProviderCatalog).not.toHaveBeenCalledWith("localx", "atlas");
    fireEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
    await waitFor(() => expect(document.querySelector('[data-slot="model-selector-content"]')).not.toBeNull());
    expect(screen.queryByText("Atlas catalog model")).toBeNull();
    storeMock.catalogBySource = { ...storeMock.catalogBySource, grove: { localx: { status: "loaded", models: [item("grove-only", "Grove catalog model")] } } };
    view.rerender(<App />);
    const picker = within(document.querySelector<HTMLElement>('[data-slot="model-selector-content"]')!);
    expect(await picker.findByText("Grove catalog model")).toBeVisible();
    expect(picker.queryByText("Atlas catalog model")).toBeNull();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(document.querySelector('[data-slot="model-selector-content"]')).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Save for new conversations" }));
    expect(storeMock.setAgentRunDefaults).toHaveBeenCalledExactlyOnceWith("grove", "localx:grove-only", null, true);
    expect(storeMock.selectedAgent).toBe(atlas);
    expect(storeMock.selectAgent).not.toHaveBeenCalled();
  } finally { discardSettingsDraft("grove"); }
});

it.each(["source switch", "generation change"] as const)("refreshes the credential card after a pending write settles across a %s", async (transition) => {
  await page.viewport(1440, 900);
  const options = { supportsCapabilitySetup: true, supportsCapabilityActions: true, supportsCredentialSetup: true } as const;
  const atlas = agent("atlas", { ...options, label: "Atlas", generation: "first" });
  const grove = agent("grove", { ...options, label: "Grove", generation: "first" });
  storeMock.agents = [atlas, grove] as never;
  storeMock.selectedAgent = atlas as never;
  const setup = vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
  const actions = vi.spyOn(api, "capabilityActions").mockResolvedValue(capabilityActions);
  let committed = false;
  const credentials = vi.spyOn(api, "credentials").mockImplementation(async sourceId => sourceId === "atlas" && committed ? {
    ...credentialSnapshot,
    cards: credentialSnapshot.cards.map(card => card.id === "telegram" ? { ...card, fields: [{ id: "bot", state: "set" }] } : card),
  } : credentialSnapshot);
  let finish!: () => void;
  const save = vi.spyOn(api, "saveCredentials").mockImplementation((_source, input) => new Promise(resolve => {
    finish = () => { committed = true; resolve({ outcome: "saved", card: input.card, process: input.process }); };
  }));
  const telegram = () => within(capabilityNode("telegram"));
  try {
    const view = render(<App />);
    window.dispatchEvent(new CustomEvent("mono-agent:agent-settings", { detail: { section: "capabilities" } }));
    await expandCapability("telegram");
    const submit = await screen.findByRole("form", { name: "Save telegram credentials" });
    fireEvent.change(within(submit).getByLabelText("Bot credential"), { target: { value: "fictional-atlas-credential" } });
    fireEvent.click(within(submit).getByRole("button", { name: "Confirm Save credentials" }));
    expect(save).toHaveBeenCalledTimes(1);
    if (transition === "source switch") {
      await chooseSettingsAgent("Grove, online");
      await expandCapability("telegram");
      expect(await screen.findByRole("form", { name: "Save telegram credentials" })).toBeVisible();
      expect(telegram().getByText("Bot credential: not set")).toBeVisible();
      await chooseSettingsAgent("Atlas, online");
    } else {
      const next = { ...atlas, generation: "second" };
      storeMock.selectedAgent = next as never;
      storeMock.agents = [next, grove] as never;
      view.rerender(<App />);
    }
    expect(await screen.findByRole("button", { name: "Saving…" })).toBeDisabled();
    expect(telegram().getByText("Bot credential: not set")).toBeVisible();
    const readsBeforeCompletion = credentials.mock.calls.length;
    finish();
    expect(await telegram().findByText("Bot credential: set")).toBeVisible();
    if (transition === "generation change") {
      expect(telegram().getByText(/Save outcome uncertain/)).toBeVisible();
      expect(telegram().queryByText("Saved; applies on next start.")).toBeNull();
    } else expect(telegram().getByText("Saved; applies on next start.")).toBeVisible();
    expect(credentials.mock.calls.slice(readsBeforeCompletion).map(([id]) => id)).toEqual(["atlas"]);
  } finally { setup.mockRestore(); actions.mockRestore(); credentials.mockRestore(); save.mockRestore(); }
});


it("uses current provider evidence for the Settings agent and aggregates without starting checks", async () => {
  await page.viewport(1440, 900);
  const atlas = agent("atlas", { label: "Atlas", generation: "first", supportsProviderAuth: true });
  const grove = agent("grove", { label: "Grove", generation: "first", supportsProviderAuth: true });
  storeMock.agents = [atlas, grove] as never;
  storeMock.selectedAgent = atlas as never;
  const row = { providerId: "fictional", label: "Fictional provider", state: "present", verification: "not_verified", methods: [], usages: [] } as const;
  const generatedAt = new Date().toISOString();
  const response = (provider: import("./types").ProviderAuthProviderStatus) => ({ schema: "mono-agent.provider-auth.v1", generatedAt, providers: [provider] } as const);
  const reads = vi.spyOn(api, "providerAuthStatus").mockImplementation(async sourceId => response(sourceId === "atlas"
    ? { ...row, state: "missing" } : { ...row, lastFailure: { kind: "provider_auth", message: "Example refusal", observedAt: generatedAt } }));
  const checks = vi.spyOn(api, "beginProviderAuthCheck");
  const refresh = vi.spyOn(api, "refreshProviderUsage");
  const setup = vi.spyOn(api, "capabilitySetup");
  setSettingsDraft("atlas", { model: "grove/preview", effort: "low" });
  try {
    const view = render(<App />);
    const gear = screen.getByRole("button", { name: "Agent settings gear" });
    gear.focus();
    await userEvent.keyboard("{Enter}");
    const scope = screen.getByRole("button", { name: "Agent", expanded: true });
    const providers = await screen.findByRole("button", { name: "Providers Sign-in required" });
    expect(providers.querySelector("[role=status], [aria-live]")).toBeNull();
    const snapshotReads = reads.mock.calls.length;
    scope.focus();
    await userEvent.keyboard(" ");
    expect(scope).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: /Providers/ })).toBeNull();
    expect(scope).toHaveAccessibleDescription("2 need attention");
    await userEvent.keyboard("{Enter}");
    providers.focus();
    await userEvent.keyboard("{Enter}");
    expect(providers).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("heading", { name: "Providers", level: 1 })).toHaveFocus();
    expect(reads).toHaveBeenCalledTimes(snapshotReads);

    await chooseSettingsAgent("Grove, online");
    await screen.findByRole("button", { name: "Providers Needs attention" });
    fireEvent.click(scope);
    expect(scope).toHaveAccessibleDescription("Needs attention");
    fireEvent.click(scope);
    let deliver!: (snapshot: ReturnType<typeof response>) => void;
    reads.mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }));
    const next = { ...grove, generation: "second" };
    storeMock.agents = [atlas, next] as never;
    view.rerender(<App />);
    expect(screen.getByRole("button", { name: "Providers" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Providers Needs attention" })).toBeNull();
    await waitFor(() => expect(deliver).toBeTypeOf("function"));
    deliver(response(row));
    expect(await screen.findByText("Not verified")).toBeVisible();
    expect(screen.getByRole("button", { name: "Providers" })).toBeVisible();
    expect(checks).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(setup).not.toHaveBeenCalled();
  } finally { discardSettingsDraft("atlas"); reads.mockRestore(); checks.mockRestore(); refresh.mockRestore(); setup.mockRestore(); }
});

it("retains a definite Capabilities error only from a current report and never loads it just for a badge", async () => {
  await page.viewport(1440, 900);
  const atlas = agent("atlas", { label: "Atlas", generation: "first", supportsCapabilitySetup: true });
  storeMock.selectedAgent = atlas as never;
  storeMock.agents = [atlas] as never;
  const setup = vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
  try {
    const view = render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    expect(screen.getByRole("button", { name: "Capabilities" })).toBeVisible();
    expect(setup).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Capabilities" }));
    expect(await screen.findByRole("button", { name: "Capabilities Needs attention" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Providers" }));
    expect(screen.getByRole("button", { name: "Capabilities Needs attention" })).toBeVisible();
    expect(setup).toHaveBeenCalledTimes(1);
    const refreshed = { ...atlas, generation: "second" };
    storeMock.selectedAgent = refreshed as never;
    storeMock.agents = [refreshed] as never;
    view.rerender(<App />);
    expect(screen.getByRole("button", { name: "Capabilities" })).toBeVisible();
    expect(setup).toHaveBeenCalledTimes(1);
    setup.mockRejectedValueOnce(new Error("Example report unavailable"));
    fireEvent.click(screen.getByRole("button", { name: "Capabilities" }));
    await screen.findByRole("button", { name: "Retry capability status" });
    expect(screen.getByRole("button", { name: "Capabilities" })).toBeVisible();
    expect(setup).toHaveBeenCalledTimes(2);
    setup.mockResolvedValueOnce({ ...capabilitySnapshot, cards: capabilitySnapshot.cards.filter(card => card.status !== "error") });
    fireEvent.click(screen.getByRole("button", { name: "Retry capability status" }));
    await screen.findByRole("heading", { name: "Identity & models", level: 2 });
    expect(screen.getByRole("button", { name: "Capabilities" })).toBeVisible();
  } finally { setup.mockRestore(); }
});

it("uses the existing host cache for the restart badge without starting an update check", async () => {
  await page.viewport(1440, 900);
  const { restartPending, view } = await import("./test/host-update-fixtures");
  resetHostUpdateState();
  const read = vi.spyOn(api, "hostUpdate").mockResolvedValue(view(restartPending));
  const check = vi.spyOn(api, "checkHostUpdate");
  try {
    await loadHostUpdate();
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    const console = screen.getByRole("button", { name: /Console Shared by all agents/, expanded: false });
    expect(console).toHaveAccessibleDescription("Restart pending");
    fireEvent.click(console);
    expect(screen.getByRole("button", { name: "Updates Restart pending" })).toBeVisible();
    expect(read).toHaveBeenCalledTimes(1);
    expect(check).not.toHaveBeenCalled();
  } finally { read.mockRestore(); check.mockRestore(); resetHostUpdateState(); }
});

it.each([390, 1440])("separates Updates service titles and supporting text from facts at %ipx", async width => {
  await page.viewport(width, 900);
  window.history.replaceState(null, "", "/?settings=updates");
  const { availableNightly, view } = await import("./test/host-update-fixtures");
  const read = vi.spyOn(api, "hostUpdate").mockResolvedValue(view(availableNightly));
  resetHostUpdateState();
  try {
    render(<App />);
    const title = await screen.findByText("Web console", { selector: ".host-update-service-head b" });
    const row = title.closest(".host-update-service")!;
    expect(getComputedStyle(title).fontSize).toBe(settingsType(title, "body"));
    expect(getComputedStyle(title).fontWeight).toBe("650");
    // The running build is supporting text; the state is a compact pill beside the title.
    const build = getComputedStyle(row.querySelector(".host-update-service-build")!);
    expect(build.fontSize).toBe(settingsType(row, "help"));
    expect(build.fontWeight).toBe("400");
    const pill = row.querySelector<HTMLElement>(".host-update-pill")!;
    expect(pill).toHaveTextContent("Older build");
    expect(getComputedStyle(pill).fontSize).toBe(settingsType(pill, "meta"));
    expect(getComputedStyle(pill).fontWeight).toBe("700");
    // The install's facts are collapsed until asked for, then read as facts.
    const details = screen.getByText("Install details").closest("details")!;
    expect(details.open).toBe(false);
    fireEvent.click(screen.getByText("Install details"));
    await vi.waitFor(() => { expect(details.open).toBe(true); });
    // Embedded Updates reads on the Settings type scale, with its install details open.
    expectReadableType();
    const fact = getComputedStyle(details.querySelector(".host-update-fact dd")!);
    expect(fact.fontSize).toBe(settingsType(details, "body"));
    expect(fact.fontWeight).toBe("600");
  } finally { read.mockRestore(); resetHostUpdateState(); }
});

it.each([
  ["sign in", "Settings: Providers", "Providers"], ["quota history", "Settings: Usage analytics", "Usage analytics"],
  ["restart", "Settings: Restart & status", "Restart & status"], ["agent build", "Settings: About this agent", "About this agent"],
  ["console version", "Settings: About this console", "About this console"], ["theme", "Settings: Appearance", "Appearance"],
  ["updates", "Settings: Updates", "Updates"], ["readiness", "Settings: Capabilities", "Capabilities"],
])("opens a page, not a mutation, when the palette matches %s", async (query, label, title) => {
  await page.viewport(1440, 900);
  const restart = vi.spyOn(api, "requestAgentRestart");
  const auth = vi.spyOn(api, "beginProviderAuth");
  const check = vi.spyOn(api, "checkHostUpdate");
  const usage = vi.spyOn(api, "usageAnalytics").mockRejectedValue(new Error("Example history unavailable"));
  const update = vi.spyOn(api, "hostUpdate").mockResolvedValue({ update: { state: "unsupported", reason: "not_managed" }, checking: false });
  try {
    render(<App />);
    window.dispatchEvent(new Event("mono-agent:command"));
    const field = await screen.findByRole("textbox", { name: "Search commands" });
    fireEvent.change(field, { target: { value: query } });
    expect(screen.getByRole("option", { name: label })).toBeEnabled();
    fireEvent.keyDown(field, { key: "Enter" });
    expect(await screen.findByRole("heading", { name: title, level: 1 })).toHaveFocus();
    expect(restart).not.toHaveBeenCalled();
    expect(auth).not.toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
  } finally { restart.mockRestore(); auth.mockRestore(); check.mockRestore(); usage.mockRestore(); update.mockRestore(); }
});

it("keeps the Settings agent when the palette opens another Agent page", async () => {
  await page.viewport(1440, 900);
  const atlas = agent("atlas", { label: "Atlas" });
  const grove = agent("grove", { label: "Grove" });
  storeMock.selectedAgent = atlas as never;
  storeMock.agents = [atlas, grove] as never;
  render(<App />);
  fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
  await chooseSettingsAgent("Grove, online");
  window.dispatchEvent(new Event("mono-agent:command"));
  const search = await screen.findByRole("textbox", { name: "Search commands" });
  fireEvent.change(search, { target: { value: "agent build" } });
  expect(screen.getByRole("option", { name: "Settings: About this agent" })).toBeEnabled();
  fireEvent.keyDown(search, { key: "Enter" });
  expect(await screen.findByRole("heading", { name: "About this agent", level: 1 })).toHaveFocus();
  expect(screen.getByText("Agent · Grove", { exact: true })).toBeVisible();
  expect(storeMock.selectedAgent).toBe(atlas);
  expect(storeMock.selectAgent).not.toHaveBeenCalled();
});

it("offers console settings but not agent actions when there is no agent", async () => {
  await page.viewport(1440, 900);
  storeMock.selectedAgent = null;
  render(<App />);
  window.dispatchEvent(new Event("mono-agent:command"));
  const field = await screen.findByRole("textbox", { name: "Search commands" });
  fireEvent.change(field, { target: { value: "settings" } });
  expect(screen.getByRole("option", { name: "Settings: Providers" })).toBeDisabled();
  expect(screen.getByRole("option", { name: "Settings: Appearance" })).toBeEnabled();
  fireEvent.click(screen.getByRole("option", { name: "Settings: Appearance" }));
  expect(await screen.findByRole("heading", { name: "Appearance", level: 1 })).toBeVisible();
});

it("cross-links Providers and Usage in the same phone history entry and for the same Settings agent", async () => {
  await page.viewport(390, 844);
  const atlas = agent("atlas", { label: "Atlas" });
  const grove = agent("grove", { label: "Grove" });
  storeMock.selectedAgent = atlas as never;
  storeMock.agents = [atlas, grove] as never;
  const mock = vi.spyOn(api, "usageAnalytics").mockRejectedValue(new Error("Example history unavailable"));
  try {
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    await chooseSettingsAgent("Grove, online");
    const providers = screen.getByRole("button", { name: "Providers" });
    fireEvent.click(providers);
    const positionInLeaf = position();
    const history = screen.getByRole("link", { name: "View usage history" });
    expect(history).toHaveAttribute("href", "?agent=grove&settings=usage");
    // A modified click is not consumed by the in-app route handler.
    let prevented: boolean | undefined;
    const intercept = (event: MouseEvent) => { prevented = event.defaultPrevented; event.preventDefault(); };
    window.addEventListener("click", intercept, { once: true });
    fireEvent.click(history, { metaKey: true });
    expect(prevented).toBe(false);
    expect(position()).toBe(positionInLeaf);
    fireEvent.click(history);
    expect(await screen.findByRole("heading", { name: "Usage analytics", level: 1 })).toHaveFocus();
    expect(mock).toHaveBeenCalledWith("grove", expect.any(Object), expect.any(AbortSignal));
    expect(position()).toBe(positionInLeaf);
    const access = screen.getByRole("link", { name: "Manage provider access" });
    expect(access).toHaveAttribute("href", "?agent=grove&settings=providers");
    fireEvent.click(access);
    expect(screen.getByRole("heading", { name: "Providers", level: 1 })).toHaveFocus();
    expect(position()).toBe(positionInLeaf);
    fireEvent.click(screen.getByRole("button", { name: "Back to settings" }));
    await waitFor(() => expect(providers).toHaveFocus());
    expect(storeMock.selectedAgent).toBe(atlas);
  } finally { mock.mockRestore(); }
});

it.each([320, 390, 901, 1024, 1440])("keeps compact Capabilities and Usage content scoped and readable at %ipx", async width => {
  await page.viewport(width, 900);
  const { usageAnalyticsFixture } = await import("./test/usage-analytics-fixtures");
  const fixture = usageAnalyticsFixture();
  const atlas = agent("atlas", { label: "Atlas", supportsCapabilitySetup: true, supportsProviderUsageHistory: true });
  storeMock.selectedAgent = atlas as never;
  storeMock.agents = [atlas] as never;
  const setup = vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
  const usage = vi.spyOn(api, "usageAnalytics").mockResolvedValue(fixture.data);
  const history = vi.spyOn(api, "providerUsageHistory").mockResolvedValue(fixture.history);
  const overflow = () => {
    expect(document.documentElement.scrollWidth).toBe(width);
    const content = document.querySelector<HTMLElement>(".settings-page .settings-content")!;
    expect(content.scrollWidth).toBeLessThanOrEqual(content.clientWidth + 1);
  };
  try {
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    const directory = screen.getByRole("navigation", { name: "Settings" });
    expect(within(directory).getByRole("button", { name: "Agent" })).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(within(directory).getByRole("button", { name: "Capabilities" }));
    const pageTitle = screen.getByRole("heading", { name: "Capabilities", level: 1 });
    const capabilities = within(pageTitle.closest(".settings-page") as HTMLElement);
    const setupTitle = await capabilities.findByRole("heading", { name: "Identity & models", level: 2 });
    const memory = await expandCapability("memory");
    const memoryTitle = capabilities.getByRole("heading", { name: "Memory", level: 3 });
    const groupLabel = capabilities.getByText("Identity & models", { selector: ".cap-group-title" });
    const nodeLabel = within(memory).getByText("Memory", { selector: ".cap-node-title" });
    expect(pageTitle.compareDocumentPosition(setupTitle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(setupTitle.compareDocumentPosition(memoryTitle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(getComputedStyle(pageTitle).fontSize).toBe(settingsType(pageTitle, "page"));
    expect(getComputedStyle(groupLabel).fontSize).toBe(settingsType(groupLabel, "meta"));
    expect(getComputedStyle(groupLabel).textTransform).toBe("uppercase");
    expect(getComputedStyle(nodeLabel).fontSize).toBe(settingsType(nodeLabel, "title"));
    // The hierarchy is real: page > node title > group label, and nothing below the 11px floor.
    expect(parseFloat(getComputedStyle(pageTitle).fontSize)).toBeGreaterThan(parseFloat(getComputedStyle(nodeLabel).fontSize));
    expect(parseFloat(getComputedStyle(nodeLabel).fontSize)).toBeGreaterThan(parseFloat(getComputedStyle(groupLabel).fontSize));
    expect(parseFloat(getComputedStyle(groupLabel).fontSize)).toBeGreaterThanOrEqual(11);
    fireEvent.click(within(memory).getByText("Manual setup"));
    overflow();
    if (width <= 900) {
      fireEvent.click(screen.getByRole("button", { name: "Back to settings" }));
      await waitFor(() => expect(screen.getByRole("navigation", { name: "Settings" })).toBeVisible());
    }
    fireEvent.click(screen.getByRole("button", { name: "Usage analytics" }));
    const usageTitle = screen.getByRole("heading", { name: "Usage analytics", level: 1 });
    const analytics = within(usageTitle.closest(".settings-page") as HTMLElement);
    const quotaTitle = await analytics.findByRole("heading", { name: "Subscription quota history", level: 2 });
    expect(getComputedStyle(quotaTitle).fontSize).toBe(settingsType(quotaTitle, "meta"));
    const quotaValue = (await analytics.findAllByText(/% used$/))[0]!;
    expect(getComputedStyle(quotaValue).fontSize).toBe(settingsType(quotaValue, "body"));
    expect(getComputedStyle(quotaValue).fontWeight).toBe("600");
    const quotaHeader = quotaValue.closest(".usage-quota-window-heading")!;
    const reset = quotaHeader.querySelector(".usage-quota-reset-time")!;
    expect(getComputedStyle(reset).fontSize).toBe(settingsType(reset, "help"));
    expect(getComputedStyle(reset).fontWeight).toBe("400");
    if (width === 1440) {
      // Some locales or clocks add a longer timezone label. Test the text's
      // hierarchy here; the static desktop fixture checks the one-line layout.
      fireEvent.click(analytics.getAllByText("Quota observations and account boundaries")[0]!);
      const table = analytics.getByRole("region", { name: "Codex quota observations" });
      const cells = table.querySelectorAll<HTMLTableCellElement>("tbody > tr:first-child td");
      expect(getComputedStyle(cells[0]!).fontWeight).toBe("600");
      const supporting = within(cells[0]!).getByText(/checks in stored span/);
      expect(getComputedStyle(supporting).fontWeight).toBe("400");
      expect(getComputedStyle(cells[1]!).fontWeight).toBe("400");
      expect(getComputedStyle(cells[1]!).fontSize).toBe(settingsType(cells[1]!, "body"));
      expect(getComputedStyle(cells[1]!).fontVariantNumeric).toBe("tabular-nums");
      fireEvent.change(analytics.getByRole("combobox", { name: "Inspect bucket" }), { target: { value: "12" } });
      const breakdown = within(analytics.getByRole("table", { name: /Model breakdown/ }));
      const rowHead = getComputedStyle(breakdown.getAllByRole("rowheader")[0]!);
      expect(rowHead.fontSize).toBe(settingsType(table, "body"));
      expect(rowHead.fontWeight).toBe("600");
      expect(getComputedStyle(breakdown.getAllByRole("cell")[0]!).fontSize).toBe(rowHead.fontSize);
      expect(getComputedStyle(breakdown.getByRole("columnheader", { name: "Provider / model" })).fontSize).toBe(settingsType(table, "help"));
    }
    // Embedded Usage analytics keeps the same floor; chart axis labels sit exactly on it.
    expectReadableType();
    const card = await analytics.findByRole("heading", { name: "Codex", level: 3 });
    expect(getComputedStyle(card).fontSize).toBe(settingsType(card, "body"));
    const axis = analytics.getAllByRole("img").find(node => node.classList.contains("usage-chart"));
    expect(axis).toBeDefined();
    expect(axis!.getBoundingClientRect().width).toBeGreaterThan(100);
    overflow();
    if (width > 900) expect(screen.getByRole("button", { name: "Usage analytics", current: "page" })).toBeVisible();
  } finally { setup.mockRestore(); usage.mockRestore(); history.mockRestore(); }
});


it("keeps everyday commands visible and does not run one for a punctuation-only search", async () => {
  await page.viewport(1440, 900);
  render(<App />);
  window.dispatchEvent(new Event("mono-agent:command"));
  const field = await screen.findByRole("textbox", { name: "Search commands" });
  const lastCommonAction = screen.getByRole("option", { name: "Show archived conversations" });
  expect(lastCommonAction.getBoundingClientRect().bottom).toBeLessThanOrEqual(lastCommonAction.parentElement!.getBoundingClientRect().bottom);
  fireEvent.change(field, { target: { value: "/" } });
  fireEvent.keyDown(field, { key: "Enter" });
  expect(screen.getByText("No matching commands")).toBeVisible();
  expect(screen.queryAllByRole("option")).toHaveLength(0);
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  expect(storeMock.createThread).not.toHaveBeenCalled();
});

it.each(["cancelled", "failed"] as const)("keeps a definite provider badge when sign-in is %s without a credential write", async outcome => {
  await page.viewport(1440, 900);
  const atlas = agent("atlas", { label: "Atlas", supportsProviderAuth: true });
  storeMock.agents = [atlas] as never;
  storeMock.selectedAgent = atlas as never;
  const method = { authType: "api_key", strategy: "api_key_prompt", label: "Example key", recommended: true } as const;
  const now = new Date().toISOString();
  const reads = vi.spyOn(api, "providerAuthStatus").mockResolvedValue({ schema: "mono-agent.provider-auth.v1", generatedAt: now,
    providers: [{ providerId: "fictional", label: "Fictional provider", state: "missing", verification: "not_verified", methods: [method], usages: [] }] });
  const start = vi.spyOn(api, "beginProviderAuth").mockResolvedValue({
    schema: "mono-agent.provider-auth-session.v1", id: "fictional-session", providerId: "fictional", authType: "api_key", strategy: "api_key_prompt",
    state: outcome === "failed" ? "failed" : "awaiting_input", createdAt: now, updatedAt: now, expiresAt: new Date(Date.now() + 300_000).toISOString(),
    ...(outcome === "failed" ? {} : { prompt: { id: "key", type: "secret", message: "Example key" } }),
  });
  const cancel = vi.spyOn(api, "cancelProviderAuth").mockResolvedValue(undefined);
  try {
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    fireEvent.click(await screen.findByRole("button", { name: "Providers Sign-in required" }));
    fireEvent.click(await screen.findByRole("button", { name: "Authenticate Fictional provider" }));
    if (outcome === "cancelled") fireEvent.click(await screen.findByRole("button", { name: "Cancel authentication" }));
    fireEvent.click(await screen.findByRole("button", { name: "Close authentication" }));
    expect(screen.getByRole("button", { name: "Providers Sign-in required", current: "page" })).toBeVisible();
    expect(reads).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(outcome === "cancelled" ? 1 : 0);
  } finally { reads.mockRestore(); start.mockRestore(); cancel.mockRestore(); }
});

it("uses the current generation's Subagents row state for the Capabilities badge", async () => {
  await page.viewport(1440, 900);
  const atlas = agent("atlas", { label: "Atlas", generation: "first", supportsCapabilitySetup: true, supportsCapabilityActions: true });
  storeMock.agents = [atlas] as never;
  storeMock.selectedAgent = atlas as never;
  const setup = vi.spyOn(api, "capabilitySetup").mockResolvedValue({ ...capabilitySnapshot, cards: capabilitySnapshot.cards.filter(card => card.status !== "error") });
  const actions = vi.spyOn(api, "capabilityActions").mockResolvedValueOnce({ ...capabilityActions,
    actions: capabilityActions.actions.map(action => action.id === "subagents-enable" ? { ...action, active: false, available: false, reason: "candidate-invalid" } : action) }).mockResolvedValue(capabilityActions);
  try {
    const view = render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    expect(actions).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Capabilities" }));
    expect(await within(await expandCapability("subagents")).findByText("Needs attention")).toBeVisible();
    expect(screen.getByRole("button", { name: "Capabilities Needs attention" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Providers" }));
    expect(screen.getByRole("button", { name: "Capabilities Needs attention" })).toBeVisible();
    const next = { ...atlas, generation: "second" };
    storeMock.selectedAgent = next as never;
    storeMock.agents = [next] as never;
    view.rerender(<App />);
    expect(screen.getByRole("button", { name: "Capabilities" })).toBeVisible();
    expect(actions).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Capabilities" }));
    expect(await within(await expandCapability("subagents")).findByText("Disabled")).toBeVisible();
    expect(screen.getByRole("button", { name: "Capabilities" })).toBeVisible();
    expect(actions).toHaveBeenCalledTimes(2);
  } finally { setup.mockRestore(); actions.mockRestore(); }
});

it("selects and runs the first enabled palette option when an agent action is disabled", async () => {
  await page.viewport(1440, 900);
  storeMock.selectedAgent = null;
  render(<App />);
  window.dispatchEvent(new Event("mono-agent:command"));
  const field = await screen.findByRole("textbox", { name: "Search commands" });
  fireEvent.change(field, { target: { value: "about" } });
  const agentAbout = screen.getByRole("option", { name: "Settings: About this agent" });
  expect(agentAbout).toBeDisabled();
  expect(agentAbout).toHaveAttribute("aria-selected", "false");
  expect(screen.getByRole("option", { selected: true })).toHaveAccessibleName("Settings: About this console");
  fireEvent.keyDown(field, { key: "Enter" });
  expect(await screen.findByRole("heading", { name: "About this console", level: 1 })).toHaveFocus();
});

it.each([ ["Café", "cafe\u0301"], ["Cafe\u0301", "café"] ])("matches canonically equivalent palette text (%s)", async (label, query) => {
  await page.viewport(1440, 900);
  storeMock.selectedAgent = agent("atlas", { label }) as never;
  render(<App />);
  window.dispatchEvent(new Event("mono-agent:command"));
  const field = await screen.findByRole("textbox", { name: "Search commands" });
  fireEvent.change(field, { target: { value: query } });
  expect(screen.getByRole("option", { name: `Agent settings · ${label}`, selected: true })).toBeVisible();
  expect(screen.queryByText("No matching commands")).toBeNull();
});

it.each(["sign-in", "check"] as const)("keeps the settled %s status read when its result panel disappears", async transition => {
  await page.viewport(1440, 900);
  const atlas = agent("atlas", { label: "Atlas", supportsProviderAuth: true, supportsProviderAuthChecks: true });
  storeMock.selectedAgent = atlas as never;
  storeMock.agents = [atlas] as never;
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 300_000).toISOString();
  const method = { authType: "api_key", strategy: "api_key_prompt", label: "Example key", recommended: true } as const;
  const provider = { providerId: "fictional", label: "Fictional provider", state: "missing", verification: "not_verified", methods: [method], usages: [] } as const;
  const before = { schema: "mono-agent.provider-auth.v1", generatedAt: now, providers: [provider] } as const;
  const after = { ...before, providers: [
    { ...provider, state: "present" as const }, { ...provider, providerId: "another", label: "Another provider" },
  ] };
  let signal: AbortSignal | undefined;
  let finishRead!: () => void;
  const read = vi.spyOn(api, "providerAuthStatus").mockResolvedValueOnce(before).mockImplementationOnce((_source, requestSignal) => new Promise(resolve => {
    signal = requestSignal;
    finishRead = () => resolve(after);
  }));
  const signIn = vi.spyOn(api, "beginProviderAuth").mockResolvedValue({ schema: "mono-agent.provider-auth-session.v1", id: "fictional-session",
    providerId: "fictional", authType: "api_key", strategy: "api_key_prompt", state: transition === "sign-in" ? "succeeded" : "failed",
    createdAt: now, updatedAt: now, expiresAt,
  });
  const check = vi.spyOn(api, "beginProviderAuthCheck").mockResolvedValue({ schema: "mono-agent.provider-auth-check.v1",
    id: "fictional-check", state: "completed", createdAt: now, updatedAt: now, expiresAt, results: [],
  });
  try {
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    fireEvent.click(await screen.findByRole("button", { name: "Providers Sign-in required" }));
    if (transition === "check") fireEvent.click(screen.getByRole("button", { name: "Check access" }));
    else fireEvent.click(screen.getByRole("button", { name: "Authenticate Fictional provider" }));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole("button", { name: "Providers", current: "page" })).toBeVisible();
    if (transition === "check") fireEvent.click(screen.getByRole("button", { name: "Authenticate Fictional provider" }));
    fireEvent.click(await screen.findByRole("button", { name: "Close authentication" }));
    expect(signal?.aborted).toBe(false);
    finishRead();
    expect(await screen.findByText("Another provider", { exact: true })).toBeVisible();
    expect(screen.getByRole("button", { name: "Providers Sign-in required", current: "page" })).toBeVisible();
    expect(read).toHaveBeenCalledTimes(2);
  } finally { read.mockRestore(); signIn.mockRestore(); check.mockRestore(); }
});

it("opens This browser after the existing scopes and restores the phone directory row on Back", async () => {
  await page.viewport(390, 844);
  render(<App />);
  fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
  const directory = screen.getByRole("navigation", { name: "Settings" });
  expect(within(directory).getByRole("button", { name: "Agent", expanded: true })).toBeVisible();
  expect(within(directory).getByRole("button", { name: /Console Shared by all agents/, expanded: false })).toBeVisible();
  const scope = within(directory).getByRole("button", { name: "This browser This device only", expanded: false });
  for (const control of within(directory).getAllByRole("button").filter(button => button.classList.contains("settings-scope-toggle"))) {
    const id = control.getAttribute("aria-controls");
    expect(id).toMatch(/^\S+$/);
    expect(document.getElementById(id!)).toHaveClass("settings-scope-body");
  }
  expect(directory.querySelectorAll(".settings-scope-toggle")).toHaveLength(3);
  const directoryIndex = position();
  expect(screen.queryByRole("button", { name: "Data & cache" })).toBeNull();
  fireEvent.click(scope);
  expect(scope).toHaveAttribute("aria-expanded", "true");
  const leaf = within(directory).getByRole("button", { name: "Data & cache" });
  fireEvent.click(leaf);
  expect(screen.getByRole("heading", { name: "Data & cache", level: 1 })).toHaveFocus();
  expect(screen.getByText("Not synced", { exact: true })).toBeVisible();
  expect(position()).toBe(directoryIndex + 1);
  fireEvent.click(screen.getByRole("button", { name: "Back to settings" }));
  await waitFor(() => expect(leaf).toHaveFocus());
  expect(position()).toBe(directoryIndex);
  expect(scope).toHaveAttribute("aria-expanded", "true");
});

it("opens the browser data deep link with no agent at split width", async () => {
  await page.viewport(901, 880);
  storeMock.selectedAgent = null;
  window.history.replaceState(null, "", "/?settings=browser-data");
  render(<App />);
  expect(await screen.findByRole("heading", { name: "Data & cache", level: 1 })).toBeVisible();
  expect(screen.getByRole("button", { name: "This browser This device only", expanded: true })).toBeVisible();
  expect(screen.getByRole("button", { name: "Data & cache", current: "page" })).toBeVisible();
  expect(screen.getByRole("button", { name: /Console Shared by all agents/, expanded: true })).toBeVisible();
  expect(window.location.search).toBe("");
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(901);
  expect(storeMock.selectAgent).not.toHaveBeenCalled();
});

it("changes data mode immediately and keeps the Settings choice and Dashboard footer in sync", async () => {
  await page.viewport(1440, 900);
  localStorage.removeItem(DATA_MODE_STORAGE_KEY);
  resetDataModeSession();
  try {
    render(<App />);
    window.dispatchEvent(new Event("mono-agent:command"));
    const search = await screen.findByRole("textbox", { name: "Search commands" });
    fireEvent.change(search, { target: { value: "lean" } });
    expect(screen.getByRole("option", { name: "Settings: Data & cache", selected: true })).toBeVisible();
    fireEvent.keyDown(search, { key: "Enter" });
    expect(await screen.findByRole("heading", { name: "Data & cache", level: 1 })).toHaveFocus();
    expect(screen.getByRole("radio", { name: "Auto" })).toBeChecked();
    fireEvent.click(screen.getByRole("radio", { name: "Lean" }));
    expect(readDataModeSetting()).toBe("lean");
    expect(localStorage.getItem(DATA_MODE_STORAGE_KEY)).toBe("lean");
    expect(screen.getByRole("radio", { name: "Lean" })).toBeChecked();
    expect(screen.getByRole("button", { name: /^Data Lean,/ })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /^Data Lean,/ }));
    expect(screen.getByRole("radio", { name: "Full" })).toBeChecked();
    expect(screen.getByRole("button", { name: /^Data Full,/ })).toBeVisible();
  } finally { writeDataModeSetting("auto"); localStorage.removeItem(DATA_MODE_STORAGE_KEY); resetDataModeSession(); }
});

it("requires confirmation to clear cached conversations and restores focus on cancel and success", async () => {
  await page.viewport(390, 844);
  storeMock.clearCachedData.mockClear();
  window.history.replaceState(null, "", "/?settings=browser-data");
  render(<App />);
  const trigger = screen.getByRole("button", { name: "Clear cache…" });
  fireEvent.click(trigger);
  const dialog = await screen.findByRole("alertdialog", { name: "Clear cached conversations?" });
  expect(dialog).toHaveAccessibleDescription(/Close other console tabs first/);
  await waitFor(() => expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus());
  const dialogIndex = position();
  fireEvent.touchStart(dialog, { touches: [new Touch({ identifier: 1, target: dialog, clientX: 20, clientY: 400 })] });
  fireEvent.touchEnd(dialog, { touches: [], changedTouches: [new Touch({ identifier: 1, target: dialog, clientX: 210, clientY: 401 })] });
  expect(dialog).toBeVisible();
  expect(position()).toBe(dialogIndex);
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(trigger).toHaveFocus());
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(storeMock.clearCachedData).not.toHaveBeenCalled();
  expect(screen.getByRole("heading", { name: "Data & cache", level: 1 })).toBeVisible();
  storeMock.clearCachedData.mockResolvedValueOnce({ status: "failed", retryable: true });
  fireEvent.click(trigger);
  const confirm = within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Clear cache" });
  fireEvent.click(confirm);
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not clear this browser’s cache.");
  expect(screen.queryByText("Cleared the saved cache. Other open console tabs can save their copies again.")).toBeNull();
  fireEvent.click(confirm);
  expect(await screen.findByText("Cleared the saved cache. Other open console tabs can save their copies again.")).toBeVisible();
  await waitFor(() => expect(trigger).toHaveFocus());
  expect(storeMock.clearCachedData).toHaveBeenCalledTimes(2);
});

it.each(["unsupported", "denied"] as const)("shows %s notification permission without attempting registration or testing", async state => {
  await page.viewport(390, 844);
  storeMock.selectedAgent = null;
  const ask = vi.fn();
  vi.stubGlobal("Notification", state === "unsupported" ? undefined : { permission: "denied", requestPermission: ask });
  const register = vi.spyOn(api, "registerPushSubscription");
  const send = vi.spyOn(api, "testPushSubscription");
  window.history.replaceState(null, "", "/?settings=browser-notifications");
  const view = render(<NotificationsProvider><App /></NotificationsProvider>);
  try {
    expect(screen.getByRole("heading", { name: "Notifications", level: 1 })).toBeVisible();
    expect(screen.getByText(state === "denied" ? "Denied" : "Unsupported", { exact: true })).toBeVisible();
    expect(screen.getByRole("switch", { name: "Push notifications on this device" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Send test" })).toBeDisabled();
    expect(register).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
    const direct = position();
    fireEvent.click(screen.getByRole("button", { name: "Back from settings" }));
    await waitFor(() => expect(position()).toBe(direct - 1));
    expect(await screen.findByRole("button", { name: "Agent settings gear" })).toBeVisible();
  } finally { view.unmount(); register.mockRestore(); send.mockRestore(); vi.unstubAllGlobals(); }
});

it.each(["failure", "test"] as const)("uses the real notification owner for enable %s and performs no calls merely on opening the page", async scenario => {
  await page.viewport(1440, 900);
  const fixtureKeys = [NOTIFICATIONS_STORAGE_KEY, PUSH_PENDING_DELETE_STORAGE_KEY, PUSH_SUBSCRIPTION_ENDPOINT_DIGEST_STORAGE_KEY, PUSH_SUBSCRIPTION_ID_STORAGE_KEY];
  fixtureKeys.forEach(key => localStorage.removeItem(key));
  const original = storeMock.bootstrap;
  storeMock.bootstrap = { ...original, push: { applicationServerKey: "AQ", keyFingerprint: "example-fingerprint", serviceWorkerVersion: 2 } } as typeof original;
  let permission: NotificationPermission = "default";
  const ask = vi.fn(async () => permission = "granted");
  vi.stubGlobal("Notification", { get permission() { return permission; }, requestPermission: ask });
  const subscription = { endpoint: "https://example.invalid/synthetic-push", unsubscribe: vi.fn().mockResolvedValue(true) };
  let registered: typeof subscription | null = null;
  const subscribe = vi.fn(async () => {
    if (scenario === "failure") throw new Error("Example cannot subscribe");
    registered = subscription;
    return subscription;
  });
  const worker = vi.spyOn(navigator, "serviceWorker", "get").mockReturnValue({
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    ready: Promise.resolve({ pushManager: { getSubscription: vi.fn(async () => registered), subscribe } }),
    controller: { postMessage: (_message: unknown, ports: MessagePort[]) => ports[0]?.postMessage({ version: 2 }) },
  } as unknown as ServiceWorkerContainer);
  const active = { id: "fictional-subscription", state: "active", keyFingerprint: "example-fingerprint", createdAt: "2030-01-02T00:00:00Z", updatedAt: "2030-01-02T00:00:00Z" } as const;
  const register = vi.spyOn(api, "registerPushSubscription").mockResolvedValue(active);
  const send = vi.spyOn(api, "testPushSubscription").mockResolvedValue(active);
  const remove = vi.spyOn(api, "deletePushSubscription").mockResolvedValue(undefined);
  const view = render(<NotificationsProvider><App /></NotificationsProvider>);
  try {
    window.dispatchEvent(new Event("mono-agent:command"));
    const search = await screen.findByRole("textbox", { name: "Search commands" });
    fireEvent.change(search, { target: { value: "push" } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(await screen.findByRole("heading", { name: "Notifications", level: 1 })).toHaveFocus();
    expect(screen.getByText("Not decided")).toBeVisible();
    const toggle = screen.getByRole("switch", { name: "Push notifications on this device" });
    const test = screen.getByRole("button", { name: "Send test" });
    expect(test).toBeDisabled();
    expect(ask).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(toggle);
    await waitFor(() => expect(subscribe).toHaveBeenCalledTimes(1));
    if (scenario === "failure") {
      expect(await screen.findByText(/Push could not be connected/)).toBeVisible();
      expect(toggle).not.toBeChecked();
      expect(test).toBeDisabled();
      expect(register).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    } else {
      await waitFor(() => expect(test).toBeEnabled());
      expect(toggle).toBeChecked();
      expect(await screen.findByText("Granted", { exact: true })).toBeVisible();
      expect(register).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledExactlyOnceWith("fictional-subscription"); // Existing automatic test on enable.
      send.mockRejectedValueOnce(new ApiError("Test cooldown", 429, "push_test_rate_limited"));
      fireEvent.click(test);
      expect(await screen.findByText("Wait 10 seconds before sending another test notification.")).toBeVisible();
      expect(send).toHaveBeenCalledTimes(2);
      send.mockRejectedValueOnce(new Error("Example test could not queue"));
      fireEvent.click(test);
      expect(await screen.findByText("The test notification could not be queued. Try again.")).toBeVisible();
      fireEvent.click(toggle);
      await waitFor(() => expect(subscription.unsubscribe).toHaveBeenCalledTimes(1));
      expect(remove).toHaveBeenCalledExactlyOnceWith("fictional-subscription");
      expect(toggle).not.toBeChecked();
      expect(test).toBeDisabled();
    }
  } finally { view.unmount(); storeMock.bootstrap = original; fixtureKeys.forEach(key => localStorage.removeItem(key)); worker.mockRestore(); register.mockRestore(); send.mockRestore(); remove.mockRestore(); vi.unstubAllGlobals(); }
});


it("does not report success when the cache is inaccessible and points to site data settings", async () => {
  await page.viewport(390, 844);
  window.history.replaceState(null, "", "/?settings=browser-data");
  storeMock.clearCachedData.mockResolvedValueOnce({ status: "failed", retryable: false });
  render(<App />);
  fireEvent.click(screen.getByRole("button", { name: "Clear cache…" }));
  const dialog = within(await screen.findByRole("alertdialog"));
  fireEvent.click(dialog.getByRole("button", { name: "Clear cache" }));
  expect(await dialog.findByRole("alert")).toHaveTextContent("Copies may remain. Reload and retry, or clear this site’s data");
  expect(dialog.getByRole("button", { name: "Clear cache" })).toBeDisabled();
  expect(screen.queryByText("Cleared the saved cache. Other open console tabs can save their copies again.")).toBeNull();
});

it("retains the editor across same-agent leaves and guards switch, true Back and reload", async () => {
  await page.viewport(390, 844);
  const { fixtureSettings } = await import("./test/agent-settings-fixture");
  const atlas = agent("atlas", { label: "Atlas", agentSettingsVersion: 1, supportsCapabilitySetup: true });
  const grove = agent("grove", { label: "Grove", status: "offline" });
  storeMock.selectedAgent = atlas as never;
  storeMock.agents = [atlas, grove] as never;
  const read = vi.spyOn(api, "agentSettings").mockResolvedValue(fixtureSettings());
  const setup = vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
  try {
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings gear" }));
    fireEvent.click(screen.getByRole("button", { name: "Capabilities" }));
    await expandCapability("identity");
    fireEvent.change(await screen.findByRole("textbox", { name: "Name" }), { target: { value: "Atlas Research" } });
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Back to settings" }));
    expect(await screen.findByRole("button", { name: "Capabilities Unsaved" })).toBeVisible();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "New conversations" }));
    await screen.findByRole("heading", { level: 1, name: "New conversations" });
    fireEvent.click(screen.getByRole("button", { name: "Back to settings" }));
    await userEvent.click(await screen.findByRole("button", { name: "Capabilities Unsaved" }));
    expect(await screen.findByRole("textbox", { name: "Name" })).toHaveValue("Atlas Research");
    await chooseSettingsAgent("Grove, offline");
    let dialog = await screen.findByRole("alertdialog", { name: "Discard 1 unsaved change?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    expect(screen.getByRole("button", { name: "Settings agent: Atlas, online" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Back to settings" }));
    await screen.findByRole("button", { name: "Capabilities Unsaved" });
    const directory = position();
    window.history.back();
    dialog = await screen.findByRole("alertdialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(position()).toBe(directory));
    await chooseSettingsAgent("Grove, offline");
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Discard changes" }));
    expect(await screen.findByRole("button", { name: "Settings agent: Grove, offline" })).toBeVisible();
    const clean = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(clean);
    expect(clean.defaultPrevented).toBe(false);
  } finally { read.mockRestore(); setup.mockRestore(); }
});
