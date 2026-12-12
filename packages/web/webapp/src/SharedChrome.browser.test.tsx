import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { page, userEvent } from "@vitest/browser/context";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { agent, thread, uploadLimits } from "./test/fixtures";
import "./styles.css";

type WebBrowserStatus = import("../../src/contracts.js").WebBrowserStatus;

const storeMock = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));

vi.mock("./console-store", () => ({
  useConsoleStore: () => storeMock.current,
  useUploadLimits: () => uploadLimits,
}));
vi.mock("./notifications", () => ({ NotificationBell: () => null }));
vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      searchThreads: vi.fn().mockResolvedValue({ hits: [], truncated: false }),
      browserStatus: vi.fn(),
      answerBrowserHandoff: vi.fn(),
    },
  };
});
vi.mock("./components/CronChannelHeader", () => ({ CronChannelHeader: () => null }));
vi.mock("./components/assistant-ui/Quote", () => ({ SelectionToolbar: () => null }));
vi.mock("./components/Composer", () => ({ Composer: () => null }));
vi.mock("./components/Messages", () => ({
  AskReconciliationProvider: ({ children }: { readonly children: ReactNode }) => <>{children}</>,
  AssistantMessage: () => <div data-testid="thread-message">Synthetic transcript</div>,
  SystemMessage: () => <div data-testid="thread-message" />,
  UserMessage: () => <div data-testid="thread-message" />,
}));

import { api } from "./api";
import { Chat } from "./components/Chat";
import { WebRuntimeProvider } from "./runtime";
import { BROWSER_CHANGED_EVENT, SHARED_CHROME_SEEN_KEY } from "./shared-chrome";

/** `VITE_SHARED_CHROME_SHOTS=<absolute dir>` keeps synthetic header screenshots; CI runs the assertions only. */
const shotDirectory = import.meta.env.VITE_SHARED_CHROME_SHOTS as string | undefined;
const capture = async (name: string): Promise<void> => {
  if (shotDirectory === undefined || shotDirectory.length === 0) return;
  await page.screenshot({ path: `${shotDirectory}/synthetic-${name}.png` });
};

const conversation = thread("browser-thread", "alpha", { title: "Compare two example checkout pages" });
const cronThread = { ...conversation, id: "cron-thread", trigger: { kind: "cron", jobId: "daily", configured: true } };

const status = (patch: Partial<WebBrowserStatus> = {}): WebBrowserStatus => ({
  connected: true,
  extension: { version: "0.1.0", protocol: 1, connectedAt: "2030-01-02T12:00:00.000Z" },
  groups: [],
  handoffs: [],
  ...patch,
});
const group = (driver: "agent" | "user" | "idle") => ({ threadId: conversation.id, tabCount: 2, sharedTabCount: 1, agentConnected: true, driver });
const handoff = { handoffId: "handoff-1", threadId: conversation.id, reason: "Sign in to the example shop, then press Done.", expiresAt: "2030-01-02T12:10:00.000Z" };

const chatStore = (selectedThread: unknown) => ({
  connection: "live",
  agents: [agent("alpha", { label: "Alpha" })],
  selectedAgent: agent("alpha", { label: "Alpha" }),
  selectedAgentId: "alpha",
  selectedThreadId: (selectedThread as { id: string }).id,
  selectedThread,
  threads: [selectedThread],
  detail: {
    thread: selectedThread,
    messages: [{
      id: "message-one", threadId: conversation.id, role: "assistant", parts: [{ type: "text", text: "Synthetic transcript" }],
      attachments: [], createdAt: "2030-01-02T12:00:00.000Z", updatedAt: "2030-01-02T12:00:00.000Z", status: "complete",
    }],
  },
  detailLoading: false, loading: false, selectionLoading: false, creatingThread: false, selectionError: null,
  projectsByAgent: { alpha: [] }, tagsByAgent: { alpha: [] }, loadTags: vi.fn().mockResolvedValue([]),
  model: "", effort: "", modelOptions: [], effortOptions: [], skillRegistry: { status: "ready", items: [], total: 0 },
  renameThread: vi.fn(), archiveThread: vi.fn(), unarchiveThread: vi.fn(), deleteThread: vi.fn(),
  loadProjects: vi.fn().mockResolvedValue([]), setThreadProject: vi.fn(), sendTurn: vi.fn(), sendSubmission: vi.fn(),
  sendLiveInput: vi.fn(), cancelTurn: vi.fn(), setModel: vi.fn(), setEffort: vi.fn(), retry: vi.fn(), clearActionError: vi.fn(),
  loadOlderMessages: vi.fn().mockResolvedValue(undefined), hasOlderMessages: false, loadFullToolCall: vi.fn().mockResolvedValue(false),
  showArchived: false, unreadThreadIds: new Set<string>(),
});

const mount = (selected: unknown = conversation) => {
  storeMock.current = chatStore(selected);
  return render(<WebRuntimeProvider><Chat onBack={() => undefined} /></WebRuntimeProvider>);
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  document.body.style.margin = "0";
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe.each([
  { label: "desktop", width: 1_440, height: 900 },
  { label: "phone", width: 390, height: 844 },
])("the shared Chrome chip at the $label viewport", ({ label, width, height }) => {
  it("shows on, who is driving and off in the conversation header", async () => {
    await page.viewport(width, height);
    vi.mocked(api.browserStatus).mockResolvedValue(status({ groups: [group("idle")] }));
    const { container } = mount();
    const chip = await screen.findByRole("status", { name: "Shared Chrome: Chrome on · 2 tabs" });
    expect(container.querySelector(".chat-metadata-row")).toContainElement(chip);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    expect(localStorage.getItem(SHARED_CHROME_SEEN_KEY)).toBe("1");
    await capture(`shared-chrome-${label}-on`);

    window.dispatchEvent(new CustomEvent(BROWSER_CHANGED_EVENT, { detail: status({ groups: [group("agent")] }) }));
    expect(await screen.findByRole("status", { name: "Shared Chrome: Agent driving · 2 tabs" })).toBeVisible();
    await capture(`shared-chrome-${label}-agent-driving`);

    window.dispatchEvent(new CustomEvent(BROWSER_CHANGED_EVENT, { detail: status({ groups: [group("user")] }) }));
    expect(await screen.findByRole("status", { name: "Shared Chrome: You're driving · 2 tabs" })).toBeVisible();
    await capture(`shared-chrome-${label}-user-driving`);

    window.dispatchEvent(new CustomEvent(BROWSER_CHANGED_EVENT, { detail: status({ connected: false, extension: null }) }));
    expect(await screen.findByRole("status", { name: "Shared Chrome: Chrome off" })).toBeVisible();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    await capture(`shared-chrome-${label}-off`);
  });

  it("lets the user answer an agent's handoff with Done or Cancel", async () => {
    await page.viewport(width, height);
    vi.mocked(api.browserStatus).mockResolvedValue(status({ groups: [group("agent")], handoffs: [handoff] }));
    vi.mocked(api.answerBrowserHandoff).mockResolvedValue(status({ groups: [group("idle")] }));
    mount();
    const waiting = await screen.findByRole("group", { name: "Agent needs you in Chrome" });
    expect(waiting).toHaveTextContent(width < 640 ? "Needs you" : "Chrome needs you");
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    await capture(`shared-chrome-${label}-needs-you`);
    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(api.answerBrowserHandoff).toHaveBeenCalledWith("handoff-1", "done");
    expect(await screen.findByRole("status", { name: "Shared Chrome: Chrome on · 2 tabs" })).toBeVisible();
  });
});

describe("when the shared Chrome chip stays away", () => {
  it("never appears for a console that has not seen the extension, or on cron conversations", async () => {
    vi.mocked(api.browserStatus).mockResolvedValue(status({ connected: false, extension: null }));
    mount();
    await waitFor(() => expect(api.browserStatus).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(document.querySelector(".shared-chrome-chip")).toBeNull();
    cleanup();

    vi.mocked(api.browserStatus).mockResolvedValue(status({ groups: [group("agent")] }));
    mount(cronThread);
    await waitFor(() => expect(api.browserStatus).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(document.querySelector(".shared-chrome-chip")).toBeNull();
  });

  it("keeps the handoff open and says so when the answer cannot be sent", async () => {
    vi.mocked(api.browserStatus).mockResolvedValue(status({ handoffs: [handoff] }));
    vi.mocked(api.answerBrowserHandoff).mockRejectedValue(new Error("offline"));
    mount();
    await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(api.answerBrowserHandoff).toHaveBeenCalledWith("handoff-1", "cancelled");
    expect(await screen.findByRole("alert")).toHaveTextContent("Not sent. Try again.");
    expect(screen.getByRole("group", { name: "Agent needs you in Chrome" })).toBeVisible();
  });
});
