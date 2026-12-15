import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { page, userEvent } from "@vitest/browser/context";
import { afterEach, describe, expect, it, vi } from "vitest";

import { agentAccessFor, forgetAgentAccess } from "../agent-access";
import { useBrowserChoice } from "../browser-choice";
import { useComputerChoice } from "../computer-choice";
import { forgetComposerDraft, resetComposerDraft } from "../composer-draft";
import type { AgentAccess, AgentSummary, ThreadSummary } from "../types";
import { agent, bootstrap, thread, uploadLimits } from "../test/fixtures";
import "../styles.css";

// Fictional agent and chat only. No agent, driver, desktop or browser is involved.
const storeMock = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
vi.mock("../console-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../console-store")>()),
  useConsoleStore: () => storeMock.current,
  useUploadLimits: () => uploadLimits,
}));
vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return { ...actual, api: { ...actual.api, createUpload: vi.fn(), deleteUpload: vi.fn(),
    browserStatus: vi.fn(async () => ({ connected: false, groups: [], handoffs: [] })) } };
});

import { Composer } from "./Composer";
import { WebRuntimeProvider } from "../runtime";

const shotDirectory = import.meta.env.VITE_AGENT_ENTRY_SHOTS as string | undefined;
const capture = async (name: string) => {
  if (shotDirectory) await page.screenshot({ path: `${shotDirectory}/synthetic-${name}.png` });
};

const idle = thread("chat-one", "desk");
const active: AgentAccess = { turnId: "turn-two", revision: 3, computer: { state: "active", origin: "agent" }, browser: { state: "starting", origin: "agent" } };
const working = (access?: AgentAccess): ThreadSummary => thread("chat-one", "desk", { runState: { status: "running", id: "turn-two" }, ...(access ? { agentAccess: access } : {}) } as never);
let latest: Record<string, unknown> = {};
const stops: Array<[string, string, string]> = [];

function Harness({ selected, chat, live = true, stop }: { readonly selected: AgentSummary; readonly chat: ThreadSummary; readonly live?: boolean;
  readonly stop?: () => Promise<boolean> }) {
  const data = { ...bootstrap([selected], [chat]), browserExtension: { ids: [], composerSubmissionVersion: 1 as const, agentCheckVersion: 1 as const, agentEntryVersion: 1 as const } };
  const browserChoice = useBrowserChoice(selected.sourceId, chat.id, [chat], {
    legacyStop: (threadId, turnId) => { stops.push([threadId, turnId, "browser"]); },
  });
  const computerChoice = useComputerChoice(selected.sourceId, chat.id, [chat]);
  const store: Record<string, unknown> = {
    bootstrap: data, agents: [selected], threads: [chat], visibleThreads: [chat], selectedAgent: selected, selectedThread: chat, detail: null,
    selectedAgentId: selected.sourceId, selectedThreadId: chat.id, loading: false, detailLoading: false, selectionLoading: false, selectionError: null,
    error: null, actionError: null, connection: live ? "live" : "offline", showArchived: false, model: "", effort: "", modelOptions: [], effortOptions: [],
    skillRegistry: { status: "ready", items: [], total: 0 }, selectionGeneration: 1, conversationVisible: true, browserChoice, computerChoice,
    agentEntrySupported: true, agentAccess: (item: ThreadSummary | null) => agentAccessFor(item),
    stopAgentAccess: async (threadId: string, turnId: string, capability: string) => { stops.push([threadId, turnId, capability]); return await (stop ?? (async () => true))(); },
    sendSubmission: vi.fn(), selectAgent: vi.fn(), selectThread: vi.fn(), createThread: vi.fn(), sendTurn: vi.fn(), sendLiveInput: vi.fn(), cancelTurn: vi.fn(),
    setShowArchived: vi.fn(), setModel: vi.fn(), setEffort: vi.fn(), retry: vi.fn(), clearActionError: vi.fn(),
  };
  storeMock.current = store;
  latest = store;
  return <WebRuntimeProvider><div style={{ width: "100vw", minHeight: "320px", paddingTop: "200px" }}><Composer /></div></WebRuntimeProvider>;
}
const configured = agent("desk", { label: "Desk", browserIntentInstance: "10101010-1010-4010-8010-101010101010",
  browserCheckInstance: "10101010-1010-4010-8010-101010101010", computerUse: { configured: true }, agentEntry: { version: 1 } } as never);
const openMenu = async () => {
  await userEvent.click(screen.getByRole("button", { name: "Add files and tools" }));
  return await screen.findByRole("menu");
};
afterEach(() => {
  cleanup(); stops.length = 0; storeMock.current = null; forgetAgentAccess();
  forgetComposerDraft("desk", idle.id); resetComposerDraft(); localStorage.clear(); sessionStorage.clear();
});

describe.each([
  { label: "desktop", width: 1280, height: 800 },
  { label: "mobile", width: 390, height: 844 },
])("agent-started access at the $label viewport", ({ label, width, height }) => {
  it("keeps agent access compact: one entry that expands to a direct explicit Off per capability, neutral by default", async () => {
    await page.viewport(width, height);
    const view = render(<Harness selected={configured} chat={idle} />);
    await openMenu();
    // Collapsed: one short entry, no long permission rows.
    expect(screen.queryByRole("menuitemcheckbox", { name: "Browser" })).toBeNull();
    const toggle = screen.getByRole("menuitem", { name: "Agent access" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(toggle);
    const browserItem = await screen.findByRole("menuitemcheckbox", { name: "Browser" });
    const computerItem = screen.getByRole("menuitemcheckbox", { name: "This computer" });
    expect(browserItem).toHaveAttribute("aria-checked", "true");
    expect(computerItem).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("group", { name: "What the agent may start when it needs it" })).toHaveTextContent("The agent can start checked tools when needed.");
    await capture(`agent-entry-menu-${label}`);
    await userEvent.click(computerItem);
    await waitFor(() => expect((latest.computerChoice as { state: string }).state).toBe("off"));
    await userEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Browser" }));
    await waitFor(() => expect((latest.browserChoice as { explicit: boolean; neutral: boolean })).toMatchObject({ explicit: true, neutral: false }));
    expect(await screen.findByRole("menuitemcheckbox", { name: "This computer" })).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("menuitemcheckbox", { name: "Browser" })).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("menuitem", { name: /Agent access/u })).toHaveTextContent("Off");
    // Re-allowing returns to the neutral default, never to a pin.
    await userEvent.click(screen.getByRole("menuitemcheckbox", { name: "This computer" }));
    await waitFor(() => expect((latest.computerChoice as { state: string }).state).toBe("default"));
    expect(screen.getByRole("menuitem", { name: /Agent access/u })).toHaveTextContent("Browser off");
    view.unmount();

    // An unconfigured desktop never offers its choice.
    render(<Harness selected={agent("desk", { ...configured, computerUse: { configured: false } })} chat={idle} />);
    await openMenu();
    await userEvent.click(screen.getByRole("menuitem", { name: "Agent access" }));
    expect(await screen.findByRole("menuitemcheckbox", { name: "Browser" })).toBeVisible();
    expect(screen.queryByRole("menuitemcheckbox", { name: "This computer" })).toBeNull();
  });

  it("keeps an in-flight send revocable through /browser auto, /browser off and a late legacy receipt", async () => {
    await page.viewport(width, height);
    render(<Harness selected={configured} chat={idle} />);
    const input = page.getByRole("combobox", { name: "Message" });
    const inFlight = latest.browserChoice as ReturnType<typeof useBrowserChoice>;
    expect(inFlight.neutral).toBe(true);
    await input.fill("/browser auto");
    await userEvent.keyboard("{Enter}");
    expect(inFlight.revoked()).toBe(false);
    await input.fill("/browser off");
    await userEvent.keyboard("{Enter}");
    expect(inFlight.revoked()).toBe(true);
    inFlight.legacyAccepted!(idle.id, "late-receipt");
    expect(stops).toEqual([[idle.id, "late-receipt", "browser"]]);
    expect(latest.sendSubmission).not.toHaveBeenCalled();
  });

  it("revokes the running browser immediately and only changes future desktop access", async () => {
    await page.viewport(width, height);
    render(<Harness selected={configured} chat={working(active)} />);
    const input = page.getByRole("combobox", { name: "Message" });
    const choose = async (command: string) => {
      await input.fill(command);
      await userEvent.keyboard("{Enter}");
    };
    await choose("/browser off");
    expect(stops).toEqual([[idle.id, "turn-two", "browser"]]);
    expect(latest.browserChoice).toMatchObject({ explicit: true, neutral: false });
    expect(screen.getByText("Browser access: Off")).toBeVisible();
    await choose("/browser auto");
    expect(latest.browserChoice).toMatchObject({ explicit: false, neutral: true });
    expect(screen.getByText("Browser access: Auto")).toBeVisible();
    await choose("/computer on");
    expect(screen.getByRole("button", { name: /Use Computer — turn off/u })).toBeVisible();
    await choose("/computer off");
    expect(latest.computerChoice).toMatchObject({ state: "off" });
    expect(screen.getByText("Desktop control: Off for new messages")).toBeVisible();
    await choose("/computer auto");
    expect(latest.computerChoice).toMatchObject({ state: "default" });
    expect(screen.getByRole("button", { name: "Stop the agent’s desktop control for this response" })).toBeVisible();
    expect(stops).toHaveLength(1);
    expect(latest.sendSubmission).not.toHaveBeenCalled();
  });

  it("shows what the agent started with its origin and a Stop that reports failure honestly", async () => {
    await page.viewport(width, height);
    let fail = false;
    const view = render(<Harness selected={configured} chat={working(active)} stop={async () => { if (fail) throw new Error("fictional network failure"); return true; }} />);
    const group = await screen.findByRole("group", { name: "Started by the agent" });
    expect(group).toHaveTextContent("Agent is using this computer");
    expect(group).not.toHaveTextContent(/browser/u);
    await capture(`agent-access-row-${label}`);
    fail = true;
    await userEvent.click(screen.getByRole("button", { name: "Stop the agent’s desktop control for this response" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t confirm the stop");
    // A failed stop never hides the live state.
    expect(group).toHaveTextContent("Agent is using this computer");
    fail = false;
    await openMenu();
    await userEvent.click(screen.getByRole("menuitem", { name: "Agent access" }));
    await userEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Browser" }));
    await waitFor(() => expect(stops).toEqual([["chat-one", "turn-two", "computer"], ["chat-one", "turn-two", "browser"]]));
    view.unmount();

    // Another turn, a finished response or a disconnected console shows nothing.
    forgetAgentAccess();
    const other = render(<Harness selected={configured} chat={working({ ...active, turnId: "turn-one" })} />);
    expect(screen.queryByRole("group", { name: "Started by the agent" })).toBeNull();
    other.unmount();
    forgetAgentAccess();
    const offline = render(<Harness selected={configured} chat={working(active)} live={false} />);
    expect(screen.queryByRole("group", { name: "Started by the agent" })).toBeNull();
    offline.unmount();
  });
});
