import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { page, userEvent } from "@vitest/browser/context";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useBrowserChoice } from "../browser-choice";
import { useComputerChoice } from "../computer-choice";
import { forgetComposerDraft, resetComposerDraft } from "../composer-draft";
import type { AgentSummary, StartTurnInput } from "../types";
import { agent, bootstrap, thread, uploadLimits } from "../test/fixtures";
import "../styles.css";

// Fictional agent and chat only. No agent, driver, desktop or Chrome is involved.
const storeMock = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
vi.mock("../console-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../console-store")>()),
  useConsoleStore: () => storeMock.current,
  useUploadLimits: () => uploadLimits,
}));
vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return { ...actual, api: { ...actual.api, createUpload: vi.fn(), deleteUpload: vi.fn(),
    browserStatus: vi.fn(async () => ({ connected: true, extension: { version: "1.0.0", protocol: 1, connectedAt: "2030-01-02T12:00:00.000Z" },
      groups: [], handoffs: [] })) } };
});

import { Composer } from "./Composer";
import { WebRuntimeProvider } from "../runtime";

const shotDirectory = import.meta.env.VITE_COMPOSER_COMPUTER_SHOTS as string | undefined;
const capture = async (name: string) => {
  if (shotDirectory) await page.screenshot({ path: `${shotDirectory}/synthetic-${name}.png` });
};

const chat = thread("chat-one", "desk");
const sent: Array<{ text?: string; computer: boolean }> = [];
let latest: Record<string, unknown> = {};

function Harness({ selected, live = true }: { readonly selected: AgentSummary; readonly live?: boolean }) {
  const data = { ...bootstrap([selected], [chat]), browserExtension: { ids: [], composerSubmissionVersion: 1 as const, agentCheckVersion: 1 as const } };
  const browserChoice = useBrowserChoice(data, selected.sourceId, chat.id, [chat], selected, live);
  const computerChoice = useComputerChoice(selected.sourceId, chat.id, [chat]);
  const store: Record<string, unknown> = {
    bootstrap: data, agents: [selected], threads: [chat], visibleThreads: [chat], selectedAgent: selected, selectedThread: chat, detail: null,
    selectedAgentId: selected.sourceId, selectedThreadId: chat.id, loading: false, detailLoading: false, selectionLoading: false, selectionError: null,
    error: null, actionError: null, connection: live ? "live" : "offline", showArchived: false, model: "", effort: "", modelOptions: [], effortOptions: [],
    skillRegistry: { status: "ready", items: [], total: 0 }, selectionGeneration: 1, conversationVisible: true, browserChoice, computerChoice,
    sendSubmission: async (input: StartTurnInput) => { sent.push({ ...(input.text === undefined ? {} : { text: input.text }), computer: computerChoice.on }); },
    selectAgent: vi.fn(), selectThread: vi.fn(), createThread: vi.fn(), sendTurn: vi.fn(), sendLiveInput: vi.fn(), cancelTurn: vi.fn(),
    setShowArchived: vi.fn(), setModel: vi.fn(), setEffort: vi.fn(), retry: vi.fn(), clearActionError: vi.fn(),
  };
  storeMock.current = store;
  latest = store;
  return <WebRuntimeProvider><div style={{ width: "100vw", minHeight: "260px", paddingTop: "180px" }}><Composer /></div></WebRuntimeProvider>;
}
const configured = agent("desk", { label: "Desk", browserIntentInstance: "10101010-1010-4010-8010-101010101010",
  browserCheckInstance: "10101010-1010-4010-8010-101010101010", computerUse: { configured: true } });
function mount(selected: AgentSummary, live = true) {
  return render(<Harness selected={selected} live={live} />);
}
const openMenu = async () => {
  await userEvent.click(screen.getByRole("button", { name: "Add files and tools" }));
  return await screen.findByRole("menu");
};
afterEach(() => {
  cleanup(); sent.length = 0; storeMock.current = null;
  forgetComposerDraft("desk", chat.id); resetComposerDraft(); localStorage.clear(); sessionStorage.clear();
});

describe.each([
  { label: "desktop", width: 1280, height: 800 },
  { label: "mobile", width: 390, height: 844 },
])("Use Computer in the composer at the $label viewport", ({ label, width, height }) => {
  it("selects from + for new messages, shows a removable chip, sends the choice and turns off explicitly", async () => {
    await page.viewport(width, height);
    mount(configured);
    const menu = await openMenu();
    const item = await screen.findByRole("menuitemcheckbox", { name: "Use Computer" });
    expect(item).toHaveAttribute("aria-checked", "false");
    expect(item).toHaveAccessibleDescription(/see and control the desktop for new messages in this chat/u);
    expect(menu).not.toHaveTextContent(/see and control the desktop/u);
    await capture(`${label}-picker-open`);
    await userEvent.click(item);
    const chip = await screen.findByRole("button", { name: "Use Computer — turn off for new messages" });
    expect(latest.computerChoice).toMatchObject({ state: "on" });
    // Selecting Use Computer never selects or checks Chrome.
    expect(latest.browserChoice).toMatchObject({ mode: "off" });
    expect(screen.queryByRole("button", { name: /Use Browser/u })).toBeNull();
    await capture(`${label}-selected-chip`);
    expect(chip.getBoundingClientRect().right).toBeLessThanOrEqual(width);
    await userEvent.type(screen.getByRole("combobox", { name: "Message" }), "Check my notes window");
    await userEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(sent).toEqual([{ text: "Check my notes window", computer: true }]));
    // Still selected for follow-ups in this chat.
    expect(screen.getByRole("button", { name: "Use Computer — turn off for new messages" })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Use Computer — turn off for new messages" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Use Computer — turn off for new messages" })).toBeNull());
    expect(latest.computerChoice).toMatchObject({ state: "off", on: false });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add files and tools" }));
  });

  it("works alongside Chrome as an independent second choice", async () => {
    await page.viewport(width, height);
    mount(configured);
    await openMenu();
    const chrome = await screen.findByRole("menuitemcheckbox", { name: "Use Chrome" });
    await waitFor(() => expect(chrome).not.toHaveAttribute("aria-disabled", "true"));
    await userEvent.click(chrome);
    await openMenu();
    await userEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Use Computer" }));
    await screen.findByRole("button", { name: "Use Computer — turn off for new messages" });
    await screen.findByRole("button", { name: /Use Browser — turn off Chrome/u });
    await capture(`${label}-both-chips`);
    await userEvent.click(screen.getByRole("button", { name: /Use Browser — turn off Chrome/u }));
    expect(latest.computerChoice).toMatchObject({ state: "on" });
  });

  it("explains unavailable states and blocks Send while a selection cannot apply, keeping the draft", async () => {
    await page.viewport(width, height);
    const unconfigured = { ...configured, computerUse: { configured: false } };
    const view = mount(unconfigured);
    await openMenu();
    const item = await screen.findByRole("menuitemcheckbox", { name: "Use Computer" });
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).toHaveAccessibleDescription("Desktop control isn’t configured");
    expect(screen.getByText("Desktop control isn’t configured")).toBeVisible();
    await capture(`${label}-setup-needed`);
    await userEvent.keyboard("{Escape}");
    view.unmount();
    // An older agent never sees the option.
    const older = mount({ ...configured, computerUse: undefined });
    await openMenu();
    await screen.findByRole("menuitemcheckbox", { name: "Use Chrome" });
    expect(screen.queryByRole("menuitemcheckbox", { name: "Use Computer" })).toBeNull();
    await userEvent.keyboard("{Escape}");
    older.unmount();
    // Selected, then the agent goes offline: the chip stays, explains, and blocks Send.
    const selected = mount(configured);
    await openMenu();
    await userEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Use Computer" }));
    await userEvent.type(screen.getByRole("combobox", { name: "Message" }), "Keep this draft");
    selected.rerender(<Harness selected={{ ...configured, status: "offline" }} />);
    await screen.findByText("Agent offline");
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Message" })).toHaveValue("Keep this draft");
    await capture(`${label}-blocked`);
    expect(sent).toEqual([]);
  });
});
