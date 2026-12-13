import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { page, userEvent } from "@vitest/browser/context";
import { afterEach, describe, expect, it, vi } from "vitest";

import { agentAccessFor } from "../agent-access";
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
  const browserChoice = useBrowserChoice(data, selected.sourceId, chat.id, [chat], selected, live);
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
  cleanup(); stops.length = 0; storeMock.current = null;
  forgetComposerDraft("desk", idle.id); resetComposerDraft(); localStorage.clear(); sessionStorage.clear();
});

describe.each([
  { label: "desktop", width: 1280, height: 800 },
  { label: "mobile", width: 390, height: 844 },
])("agent-started access at the $label viewport", ({ label, width, height }) => {
  it("offers a direct explicit Off per capability, neutral by default, and hides it for a pinned or unconfigured capability", async () => {
    await page.viewport(width, height);
    const view = render(<Harness selected={configured} chat={idle} />);
    await openMenu();
    const browserItem = await screen.findByRole("menuitemcheckbox", { name: "Agent may use isolated browser" });
    const computerItem = screen.getByRole("menuitemcheckbox", { name: "Agent may use this computer" });
    expect(browserItem).toHaveAttribute("aria-checked", "true");
    expect(computerItem).toHaveAttribute("aria-checked", "true");
    await capture(`agent-entry-menu-${label}`);
    await userEvent.click(computerItem);
    await waitFor(() => expect((latest.computerChoice as { state: string }).state).toBe("off"));
    await openMenu();
    await userEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Agent may use isolated browser" }));
    await waitFor(() => expect((latest.browserChoice as { explicit: boolean; neutral: boolean })).toMatchObject({ explicit: true, neutral: false }));
    await openMenu();
    expect(await screen.findByRole("menuitemcheckbox", { name: "Agent may use this computer" })).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("menuitemcheckbox", { name: "Agent may use isolated browser" })).toHaveAttribute("aria-checked", "false");
    // Re-allowing returns to the neutral default, never to a pin.
    await userEvent.click(screen.getByRole("menuitemcheckbox", { name: "Agent may use this computer" }));
    await waitFor(() => expect((latest.computerChoice as { state: string }).state).toBe("default"));
    view.unmount();

    // Pinned Use Computer hides its agent item; an unconfigured desktop never shows one.
    render(<Harness selected={agent("desk", { ...configured, computerUse: { configured: false } })} chat={idle} />);
    await openMenu();
    expect(await screen.findByRole("menuitemcheckbox", { name: "Agent may use isolated browser" })).toBeVisible();
    expect(screen.queryByRole("menuitemcheckbox", { name: "Agent may use this computer" })).toBeNull();
  });

  it("shows what the agent started with its origin and a Stop that reports failure honestly", async () => {
    await page.viewport(width, height);
    let fail = false;
    const view = render(<Harness selected={configured} chat={working(active)} stop={async () => { if (fail) throw new Error("fictional network failure"); return true; }} />);
    const group = await screen.findByRole("group", { name: "Started by the agent" });
    expect(group).toHaveTextContent("Agent is using this computer");
    expect(group).toHaveTextContent("Agent is starting an isolated browser…");
    await capture(`agent-access-row-${label}`);
    fail = true;
    await userEvent.click(screen.getByRole("button", { name: "Stop the agent’s desktop control for this response" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t confirm the stop");
    // A failed stop never hides the live state.
    expect(group).toHaveTextContent("Agent is using this computer");
    fail = false;
    await userEvent.click(screen.getByRole("button", { name: "Stop the agent’s isolated browser for this response" }));
    await waitFor(() => expect(stops).toEqual([["chat-one", "turn-two", "computer"], ["chat-one", "turn-two", "browser"]]));
    view.unmount();

    // Another turn, a finished response or a disconnected console shows nothing.
    const other = render(<Harness selected={configured} chat={working({ ...active, turnId: "turn-one" })} />);
    expect(screen.queryByRole("group", { name: "Started by the agent" })).toBeNull();
    other.unmount();
    const offline = render(<Harness selected={configured} chat={working(active)} live={false} />);
    expect(screen.queryByRole("group", { name: "Started by the agent" })).toBeNull();
    offline.unmount();
  });
});
