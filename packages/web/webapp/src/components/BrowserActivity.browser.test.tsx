import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { afterEach, describe, expect, it, vi } from "vitest";

import { api } from "../api";
import { setSidePanelEmbedForTests } from "../extension-bridge";
import { WebRuntimeProvider } from "../runtime";
import { BROWSER_CHANGED_EVENT } from "../shared-chrome";
import type { WebMessage } from "../types";
import { Chat } from "./Chat";
import { useBrowserChoice } from "../browser-choice";
import { useComputerChoice } from "../computer-choice";
import { agent, thread, processJob, uploadLimits } from "../test/fixtures";
import "../styles.css";

declare module "@vitest/browser/context" {
  interface BrowserCommands {
    emulateColorScheme(colorScheme: "light" | "dark" | null): Promise<void>;
    emulateReducedMotion(reducedMotion: "reduce" | "no-preference" | null): Promise<void>;
    parkPointer(): Promise<void>;
  }
}

type BrowserStatus = import("../../../src/contracts.js").WebBrowserStatus;
type ThreadDetail = import("../../../src/contracts.js").WebBrowserThreadDetail;

const threadId = "fictional-shop-thread";
const store = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("../console-store", async importOriginal => ({
  ...(await importOriginal<typeof import("../console-store")>()),
  useConsoleStore: () => store.current, useUploadLimits: () => uploadLimits,
}));
vi.mock("../notifications", () => ({ NotificationBell: () => null }));
const shotDirectory = import.meta.env.VITE_BROWSER_ACTIVITY_SHOTS as string | undefined;
const capture = async (name: string) => {
  if (!shotDirectory) return;
  await commands.parkPointer();
  await page.screenshot({ path: `${shotDirectory}/${name}.png` });
};

const TYPED = "morgan-private@example.com";
const REASON = "Sign in to Example Mail in Chrome on your Mac, then press Done. The agent will check the delivery receipt and won't type your password.";

const step = (action: string, summary: string, extra: Record<string, unknown> = {}) => ({
  schema: 1, browser: "shared", action, kind: action === "snapshot" ? "read" : action === "open" ? "nav" : "act", ok: true, summary,
  tab: { targetId: "TARGET-CHECKOUT", title: "Example Shop checkout", host: "shop.example" }, tabCount: 2, platform: "mac", ...extra,
});
const browserCall = (id: string, args: Record<string, unknown>, structuredResult: unknown, status: "complete" | "running" | "failed" = "complete") => ({
  type: "tool-call" as const, toolCallId: id, toolName: "mcp__mono-agent-shared-browser__Browser", args, status,
  ...(structuredResult === undefined ? {} : { structuredResult }), ...(status === "running" ? {} : { executionMs: 900 }),
});

const PURPOSE = "Confirming the delivery choice";

function turn(status: "running" | "complete", options: { readonly handoff?: boolean; readonly isolated?: boolean; readonly handoffTarget?: string; readonly working?: boolean; readonly description?: string; readonly isolatedShot?: boolean } = {}): WebMessage {
  const startedAt = new Date(Date.now() - 42_000).toISOString();
  return {
    id: `fictional-${status}`, threadId, turnId: "turn", role: "assistant", status,
    createdAt: startedAt, updatedAt: startedAt, ...(status === "complete" ? { finishedAt: new Date().toISOString() } : {}), attachments: [],
    parts: [
      { type: "text", text: "I'll check out at the Example Shop." },
      { type: "tool-call", toolCallId: "fictional-read", toolName: "Read", args: { path: "notes/order.md" }, status: "complete" },
      browserCall("b-open", { action: "open", url: "https://shop.example/checkout?session=fictional-token" }, step("open", "Opened “Example Shop checkout”")),
      browserCall("b-snap", { action: "snapshot" }, step("snapshot", "Read the page")),
      { type: "tool-call", toolCallId: "fictional-bash", toolName: "Bash", args: { command: "ls" }, status: "complete" },
      browserCall("b-fill", { action: "fill", ref: "@e1", text: TYPED }, step("fill", "Filled “Email”")),
      browserCall("b-select", { action: "select", ref: "@e4", values: ["Express"] }, step("select", "Selected an option in “Delivery”")),
      browserCall("b-pass", { action: "fill", ref: "@e3", text: "not-a-real-password" }, { ...step("fill", "Fill a field"), ok: false, error: { code: "password_field_requires_user" } }, "failed"),
      ...(options.working === true ? [
        browserCall("b-shot", { action: "screenshot", description: "Keeping a picture of the summary" }, step("screenshot", "Took a screenshot")),
        browserCall("b-run", { action: "click", ref: "@e5", description: options.description ?? PURPOSE }, undefined, "running"),
      ] : []),
      ...(options.isolated === true ? [browserCall("b-iso", { action: "open", url: "https://docs.example/delivery", browser: "isolated" },
        step("open", "Opened “Delivery options”", { browser: "isolated", tab: { title: "Delivery options", host: "docs.example" }, tabCount: undefined, platform: undefined }))] : []),
      ...(options.isolatedShot === true ? [browserCall("b-iso-shot", { action: "screenshot", browser: "isolated" },
        step("screenshot", "Took a screenshot", { browser: "isolated", tab: { title: "Delivery options", host: "docs.example" }, tabCount: undefined, platform: undefined }))] : []),
      ...(options.handoff === true ? [{ type: "tool-call" as const, toolCallId: "b-handoff", toolName: "mcp__mono-agent-shared-browser__BrowserHandoff",
        args: { reason: REASON, ...(options.handoffTarget === undefined ? {} : { targetId: options.handoffTarget }) },
        status: status === "running" ? "running" as const : "complete" as const,
        ...(status === "complete" ? { result: [{ type: "text", text: "{\"outcome\":\"done\"}" }] } : {}) }] : []),
      ...(status === "complete" ? [{ type: "text" as const, text: "Done: the order is ready for you to confirm." }] : []),
    ],
  } as WebMessage;
}

const selected = agent("alpha", { label: "Example Agent", agentEntry: { version: 1 }, chromeEntry: { version: 1 } });
const base = processJob();
const job = processJob({ jobId: "job", state: "running", summary: "Purpose: Check the delivery calendar",
  origin: { ...base.origin, conversationId: `web:${threadId}`, historyBoundary: `web:${threadId}` },
  timestamps: { ...base.timestamps, startedAt: new Date().toISOString(), completedAt: null },
  wake: { ...base.wake, state: "pending", attempts: 0, lastAttemptAt: null }, exitCode: null, durationMs: null,
});
const stop = vi.fn(async () => true);
function Conversation({ message, next, offline, withJob }: { message?: WebMessage; next?: boolean; offline?: boolean; withJob?: boolean }) {
  const running = next || message?.status === "running";
  const chat = thread(threadId, selected.sourceId, { title: "Compare delivery options",
    runState: running ? { status: "running", id: next ? "next" : "turn" } : { status: "idle" } });
  const browserChoice = useBrowserChoice(selected.sourceId, threadId, [chat]);
  const computerChoice = useComputerChoice(selected.sourceId, threadId, [chat]);
  const messages = message ? [{ ...message, parts: [...message.parts, ...(withJob ? [{ type: "process-job", job }] : [])] }] : [];
  store.current = {
    bootstrap: { browserExtension: { chromeEntryVersion: 1 } }, agents: [selected], threads: [chat], visibleThreads: [chat],
    selectedAgent: selected, selectedThread: chat, detail: { thread: chat, messages }, selectedAgentId: selected.sourceId, selectedThreadId: threadId,
    loading: false, detailLoading: false, selectionLoading: false, selectionError: null, projectsByAgent: {}, tagsByAgent: {},
    error: null, actionError: null, connection: offline ? "offline" : "live", showArchived: false, model: "", effort: "", modelOptions: [], effortOptions: [],
    effectiveModel: "example/model", effectiveEffort: "", catalogByProvider: {}, ensureProviderCatalog: vi.fn(),
    skillRegistry: { status: "ready", items: [], total: 0 }, selectionGeneration: 1, conversationVisible: true, browserChoice, computerChoice,
    agentEntrySupported: true, agentAccess: () => running && !next ? { turnId: "turn", revision: 1,
      [message?.parts.some(part => part.type === "tool-call" && part.toolCallId === "b-iso") ? "browser" : "chrome"]: { state: "active", origin: "agent" } } : undefined,
    stopAgentAccess: stop, unreadThreadIds: new Set(), loadProjects: vi.fn().mockResolvedValue([]), loadTags: vi.fn().mockResolvedValue([]),
    loadFullToolCall: vi.fn().mockResolvedValue(false), hasOlderMessages: false, cancelTurn: vi.fn(),
  };
  return <div style={{ height: "100dvh", width: "100%" }}><WebRuntimeProvider><Chat onBack={() => undefined} /></WebRuntimeProvider></div>;
}

const status = (patch: Partial<BrowserStatus> = {}): BrowserStatus => ({
  connected: true,
  extension: { version: "0.0.0-test", protocol: 1, connectedAt: "2030-01-02T12:00:00.000Z", platform: "mac", features: ["focus"] },
  groups: [{ threadId, tabCount: 2, sharedTabCount: 1, agentConnected: true, driver: "agent" }],
  handoffs: [{ handoffId: "handoff-fictional", threadId, reason: REASON, expiresAt: "2030-01-02T12:10:00.000Z", targetId: "TARGET-RECEIPT" }],
  ...patch,
});

const detail: ThreadDetail = {
  connected: true, sessionOpen: true, platform: "mac", features: ["focus"], group: { title: "mono · Example Shop" }, driver: "agent", handoff: null,
  tabs: [
    { targetId: "TARGET-CHECKOUT", title: "Example Shop checkout", host: "shop.example", origin: "agent", active: true, userDriving: false },
    { targetId: "TARGET-RECEIPT", title: "Example Mail · receipts", host: "mail.example", origin: "user", active: false, userDriving: false },
  ],
};

/** A synthetic page image drawn here: never a real screenshot. */
async function syntheticJpeg(targetId = "TARGET-CHECKOUT"): Promise<Blob> {
  const receipts = targetId === "TARGET-RECEIPT";
  const canvas = new OffscreenCanvas(640, 400);
  const context = canvas.getContext("2d")!;
  context.fillStyle = "#f4f1ea";
  context.fillRect(0, 0, 640, 400);
  context.fillStyle = "#24725f";
  context.fillRect(0, 0, 640, 56);
  context.fillStyle = "#ffffff";
  context.font = "bold 24px sans-serif";
  context.fillText(receipts ? "Example Mail · Receipts (synthetic)" : "Example Shop · Checkout (synthetic)", 20, 36);
  context.fillStyle = "#191d1a";
  context.font = "18px sans-serif";
  context.fillText(receipts ? "Sign-in code request (fictional)" : "Delivery: Express", 20, 110);
  context.strokeStyle = "#cfd4cc";
  context.strokeRect(20, 140, 360, 44);
  return await canvas.convertToBlob({ type: "image/jpeg", quality: 0.8 });
}

function mockConsole(current: BrowserStatus = status()) {
  vi.spyOn(api, "threadJob").mockImplementation(() => new Promise(() => undefined));
  vi.spyOn(api, "browserStatus").mockResolvedValue(current);
  const thread = vi.spyOn(api, "browserThread").mockResolvedValue(detail);
  const focus = vi.spyOn(api, "focusBrowserTab").mockResolvedValue({ active: true, windowFocused: true });
  const shot = vi.spyOn(api, "browserScreenshot").mockImplementation(async (_thread, targetId) => await syntheticJpeg(targetId));
  const answer = vi.spyOn(api, "answerBrowserHandoff").mockResolvedValue(status({ handoffs: [] }));
  return { thread, focus, shot, answer };
}

let themed = false;
let reduced = false;
afterEach(async () => {
  cleanup();
  stop.mockClear();
  vi.restoreAllMocks();
  setSidePanelEmbedForTests(false);
  if (themed) await commands.emulateColorScheme(null);
  if (reduced) await commands.emulateReducedMotion(null);
  themed = false;
  reduced = false;
});

const noTypedText = () => {
  expect(document.body.textContent).not.toContain(TYPED);
  expect(document.body.textContent).not.toContain("not-a-real-password");
  expect(document.body.textContent).not.toContain("fictional-token");
};

const push = (detail: BrowserStatus) => window.dispatchEvent(new CustomEvent(BROWSER_CHANGED_EVENT, { detail }));
const card = () => screen.findByRole("region", { name: "Browser session" });
const details = () => screen.getByRole("button", { name: "Chrome on Mac: details" });
const working = () => status({ handoffs: [] });

describe("Browser session in Chat", () => {
  it("keeps every browser action in Activity in order, even while the job stack and session are open", async () => {
    await page.viewport(1280, 860);
    const calls = mockConsole(working());
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    const view = render(<Conversation message={turn("running")} withJob />);
    // The viewport remounts once the runtime names its conversation.
    await waitFor(async () => expect((await card()).previousElementSibling).toHaveClass("process-job-stack"));
    const session = await card();
    expect(session.closest(".activity-content")).toBeNull();
    await within(session).findByText(/Example Shop checkout · shop.example/u);
    expect(calls.shot).not.toHaveBeenCalled();
    // Browser rows lead with the action; the tool's name is there for assistive technology.
    const labels = () => Array.from(document.querySelectorAll(".activity-row-label"), node => node.textContent!.split(":")[0]);
    await waitFor(() => expect(labels().slice(0, 7)).toEqual(["Read", "Browser", "Browser", "Bash", "Browser", "Browser", "Browser"]));
    noTypedText();
    await userEvent.click(screen.getAllByRole("button", { name: /Activity/u })[0]!);
    const shelf = document.querySelector<HTMLButtonElement>(".process-job-stack-toggle")!;
    if (shelf.getAttribute("aria-expanded") !== "true") { shelf.focus(); await userEvent.keyboard("{Enter}"); }
    expect(shelf).toHaveAttribute("aria-expanded", "true");
    await userEvent.click(document.querySelector(".process-job-stack .process-job-card summary")!);
    await waitFor(() => expect(document.querySelector(".process-job-stack .process-job-card[open]")).toBeVisible());
    await capture("desktop-active");
    await userEvent.click(details());
    await userEvent.click(await screen.findByRole("button", { name: /Show Example Mail/u }));
    expect(calls.focus).toHaveBeenCalledWith(threadId, "TARGET-RECEIPT");
    await userEvent.click(screen.getByRole("button", { name: /Take a screenshot of Example Mail/u }));
    const image = await screen.findByRole("img", { name: /Screenshot of “Example Mail/u });
    const url = image.getAttribute("src");
    expect(url).toMatch(/^blob:/u);
    expect(calls.shot).toHaveBeenCalledWith(threadId, "TARGET-RECEIPT", expect.any(AbortSignal));
    await userEvent.click(details());
    expect(revoke).toHaveBeenCalledWith(url);
    await userEvent.click(screen.getByRole("button", { name: "Stop browser for this response" }));
    expect(stop).toHaveBeenCalledWith(threadId, "turn", "browser");
    view.rerender(<Conversation message={turn("complete")} />);
    await screen.findByText("Finished");
    expect(screen.queryByRole("button", { name: "Stop browser for this response" })).toBeNull();
    await capture("desktop-finished");
    push(status({ groups: [], handoffs: [] }));
    await waitFor(() => expect(document.querySelector(".browser-card")).toBeNull());
  });

  it.each([390, 360])("shows exact-target controls, disposable images and handoff at %i", async width => {
    await page.viewport(width, 844);
    await commands.emulateColorScheme("dark"); themed = true;
    setSidePanelEmbedForTests(width === 360);
    const calls = mockConsole(working());
    render(<Conversation message={turn("running")} />);
    const region = await card();
    await within(region).findByText(/Example Shop checkout · shop.example/u);
    await waitFor(() => expect(document.querySelector(".browser-state")).toHaveTextContent("Working"));
    await waitFor(() => expect(document.querySelector(".browser-card")).not.toHaveTextContent("Last known"));
    await capture(`phone-${width}-active`);
    const toggle = details();
    await userEvent.click(toggle);
    const dialog = await screen.findByRole("dialog", { name: "Chrome on Mac: details" });
    const tabs = await within(dialog).findByRole("list", { name: "Tabs in this conversation's group" });
    expect(within(tabs).getByText("Shared by you")).toBeVisible();
    expect(!!within(tabs).queryByRole("button", { name: /Show Example Mail/u })).toBe(width === 360);
    await userEvent.click(within(tabs).getByRole("button", { name: /Take a screenshot of Example Shop/u }));
    await within(dialog).findByRole("img", { name: /Screenshot of/u });
    await capture(`phone-${width}-details`);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(toggle).toHaveFocus());
    expect(screen.queryByRole("dialog")).toBeNull();
    push(status()); // a handoff can arrive before its tool call
    const waiting = await screen.findByRole("group", { name: "The agent needs you in Chrome" });
    expect(waiting).toHaveTextContent(REASON);
    // The handoff targets the shared receipts tab, not the current checkout tab.
    await waitFor(() => expect(document.querySelector(".browser-summary")).toHaveTextContent("Example Mail · receipts · mail.example"));
    expect(document.querySelector(".browser-summary")).not.toHaveTextContent("shop.example");
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    await capture(`phone-${width}-handoff`);
    await userEvent.click(within(waiting).getByRole("button", { name: "Done" }));
    expect(calls.answer).toHaveBeenCalledWith("handoff-fictional", "done");
    await waitFor(() => expect(document.querySelector(".browser-state")).toHaveTextContent("Working"));
    await userEvent.click(screen.getByRole("button", { name: "Add files and tools" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Agent access" }));
    expect(await screen.findByRole("menuitemcheckbox", { name: "Browser" })).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByText("Use Chrome")).toBeNull();
    await capture(`phone-${width}-menu`);
    noTypedText();
  });

  it("keeps expanded Agent access inside a short 320px panel with large type and scrolls to the Browser toggle", async () => {
    await page.viewport(320, 540);
    setSidePanelEmbedForTests(true);
    mockConsole(working());
    render(<>
      <style>{`
        .attachment-menu .menu-item { font-size: 20px !important; }
        .attachment-menu .attachment-menu-reason { font-size: 28px !important; }
      `}</style>
      <Conversation message={turn("running")} />
    </>);
    await card();
    const input = screen.getByRole("combobox", { name: "Message" });
    const width = input.getBoundingClientRect().width;
    await userEvent.click(screen.getByRole("button", { name: "Add files and tools" }));
    const menu = await screen.findByRole("menu");
    const expand = screen.getByRole("menuitem", { name: "Agent access" });
    await waitFor(() => expect(menu.getBoundingClientRect().top).toBeGreaterThan(0));
    // In a background frame ResizeObserver delivery may be deferred. Check
    // the very first expanded layout, not just a later repositioned popup.
    fireEvent.click(expand);
    const browser = screen.getByRole("menuitemcheckbox", { name: "Browser" });
    const rect = menu.getBoundingClientRect();
    expect(rect.bottom).toBeLessThanOrEqual(window.innerHeight);
    expect(rect.top).toBeGreaterThanOrEqual(0);
    expect(rect.left).toBeGreaterThanOrEqual(0);
    expect(rect.right).toBeLessThanOrEqual(window.innerWidth);
    expect(menu.scrollHeight).toBeGreaterThan(menu.clientHeight);
    expect(menu.scrollWidth).toBeLessThanOrEqual(menu.clientWidth);
    expect(input.getBoundingClientRect().width).toBe(width);
    expand.focus();
    menu.scrollTop = menu.scrollHeight;
    expect(browser.getBoundingClientRect().top).toBeLessThan(menu.getBoundingClientRect().top);
    await userEvent.keyboard("{ArrowDown}");
    await waitFor(() => expect(browser).toHaveFocus());
    const item = browser.getBoundingClientRect();
    expect(item.top).toBeGreaterThanOrEqual(menu.getBoundingClientRect().top);
    expect(item.bottom).toBeLessThanOrEqual(menu.getBoundingClientRect().bottom);
    await capture("phone-320-large-menu");
    await userEvent.keyboard("{Enter}");
    expect(browser).toHaveAttribute("aria-checked", "false");
  });

  it("shows no badge for connection alone, drops isolated work on the next turn and never inspects Chrome for it", async () => {
    const calls = mockConsole(status({ groups: [], handoffs: [] }));
    const view = render(<Conversation />);
    await waitFor(() => expect(api.browserStatus).toHaveBeenCalled());
    expect(document.querySelector(".browser-card")).toBeNull();
    view.rerender(<Conversation message={turn("running", { isolated: true })} />);
    expect(await card()).toHaveTextContent("Isolated browser");
    // The isolated step says so on its own row; shared Chrome is the unmarked default.
    const isolated = await screen.findByText("Isolated");
    expect(isolated.closest(".activity-row")).toHaveTextContent("Opened “Delivery options”");
    expect(document.querySelectorAll(".activity-row.is-browser .activity-row-tag")).toHaveLength(1);
    expect(await card()).toHaveTextContent("docs.example");
    view.rerender(<Conversation message={turn("complete", { isolated: true })} />);
    expect(await screen.findByText("Finished")).toBeVisible();
    view.rerender(<Conversation message={turn("complete", { isolated: true })} next />);
    await waitFor(() => expect(document.querySelector(".browser-card")).toBeNull());
    expect(calls.thread).not.toHaveBeenCalled();
  });

  it("invalidates an in-flight screenshot and its sheet on a connection change", async () => {
    await page.viewport(390, 844);
    const calls = mockConsole(working());
    let deliver!: (image: Blob) => void;
    calls.shot.mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }));
    render(<Conversation message={turn("running")} />);
    await screen.findByText("Chrome on Mac");
    await userEvent.click(details());
    await userEvent.click(await screen.findByRole("button", { name: /Take a screenshot of Example Mail/u }));
    push(status({ connected: false, extension: null, handoffs: [], groups: [] }));
    await screen.findByText("Disconnected");
    await waitFor(() => expect(calls.shot.mock.calls[0]![2]?.aborted).toBe(true));
    deliver(await syntheticJpeg());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("img", { name: /Screenshot of/u })).toBeNull();
  });
});

describe("Browser activity feed", () => {
  const browserRows = () => Array.from(document.querySelectorAll<HTMLElement>(".activity-row.is-browser"));
  const visibleText = (row: HTMLElement) => {
    const label = row.querySelector(".activity-row-label")!.cloneNode(true) as HTMLElement;
    label.querySelector(".sr-only")?.remove();
    return label.textContent;
  };

  it("leads each step with its action, shows a safe purpose while it runs and reads quietly on a desktop", async () => {
    await page.viewport(1280, 1000);
    mockConsole(working());
    const view = render(<Conversation message={turn("running", { working: true })} />);
    await card();
    // The card is re-keyed as status arrives; always read the current one.
    const session = () => document.querySelector<HTMLElement>(".browser-card")!;
    await waitFor(() => expect(browserRows()).toHaveLength(7));
    expect(browserRows().map(visibleText)).toEqual([
      "Opened “Example Shop checkout”shop.example", "Read the page", "Filled “Email”", "Selected an option in “Delivery”",
      "Left a password or code field for you", "Took a screenshot", `${PURPOSE}…`,
    ]);
    for (const row of browserRows()) {
      // Identity for assistive technology, no repeated prefix on screen.
      expect(row.querySelector(".activity-row-label .sr-only")).toHaveTextContent(/^Browser(Status|Handoff)?:/u);
      expect(row).not.toHaveTextContent(/Chrome ·/u);
      // Nothing more to reveal: no disclosure, no chevron, nothing to tab to.
      expect(row.tagName).toBe("DIV");
      expect(row.querySelector("svg.activity-row-chevron, summary, button, [tabindex]")).toBeNull();
    }
    expect(browserRows().at(-1)).toHaveClass("is-running");
    expect(browserRows()[4]).toHaveClass("is-failed");
    expect(within(browserRows()[5]!).getByText("Image kept")).toBeVisible();
    // Other tools keep their disclosure and are reachable by keyboard.
    const read = screen.getAllByText("notes/order.md")[0]!.closest(".activity-row")!;
    expect(read.tagName).toBe("DETAILS");
    read.querySelector("summary")!.focus();
    expect(read.querySelector("summary")).toHaveFocus();
    // Flat status marks and one column of durations.
    for (const dot of document.querySelectorAll(".activity-dot")) expect(getComputedStyle(dot).boxShadow).toBe("none");
    const rights = Array.from(document.querySelectorAll(".activity-row-time"), time => Math.round(time.getBoundingClientRect().right));
    expect(rights.length).toBeGreaterThan(4);
    expect(new Set(rights).size).toBe(1);
    // Quiet tonal surfaces: no framing edge or shadow around the feed or the session.
    expect(getComputedStyle(session()).boxShadow).toBe("none");
    expect(getComputedStyle(session()).borderTopColor).toBe("rgba(0, 0, 0, 0)");
    expect(getComputedStyle(session()).borderLeftColor).toBe("rgba(0, 0, 0, 0)");
    const feed = browserRows()[0]!.closest(".activity-root")!;
    expect(getComputedStyle(feed).borderLeftColor).toBe("rgba(0, 0, 0, 0)");
    expect(getComputedStyle(feed).backgroundColor).not.toBe(getComputedStyle(document.body).backgroundColor);
    // The outcome reads in primary ink at a readable size.
    const label = getComputedStyle(browserRows()[0]!.querySelector(".activity-row-label")!);
    expect(label.fontSize).toBe("12.5px");
    expect(label.color).toBe(getComputedStyle(read.querySelector(".activity-row-label")!).color);

    // The session card says what is happening once, and the open details do not repeat it.
    await waitFor(() => expect(session().querySelector(".browser-summary")).toHaveTextContent(`${PURPOSE}… · Example Shop checkout · shop.example`));
    await userEvent.click(details());
    const tabs = await within(session()).findByRole("list", { name: "Tabs in this conversation's group" });
    expect(Array.from(session().querySelectorAll(".browser-summary, .browser-note")).filter(node => node.textContent?.includes(PURPOSE))).toHaveLength(1);
    const [current, other] = within(tabs).getAllByRole("listitem");
    expect(current).toHaveAttribute("aria-current", "true");
    expect(within(current!).getByText("Current")).toBeVisible();
    expect(getComputedStyle(current!).boxShadow).toBe("none");
    expect(getComputedStyle(current!).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
    expect(getComputedStyle(other!).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(other).not.toHaveAttribute("aria-current");
    await screen.findByRole("button", { name: /Show Example Mail/u });
    noTypedText();
    await capture("feed-desktop-running");

    // Outside the vocabulary, or repeating a typed, chosen or address token (here
    // "checkout" from the address path and "a" from a typed value): the verb, on both surfaces.
    for (const description of ["Opening account with token violetorchid", "Opening the checkout", "Checking a cart",
      "Opening https://shop.example/account?session=fictional-token"]) {
      view.rerender(<Conversation message={turn("running", { working: true, description })} />);
      await waitFor(() => expect(visibleText(browserRows().at(-1)!)).toBe("Clicking…"));
      await waitFor(() => expect(session().querySelector(".browser-summary")).toHaveTextContent(/^Clicking… · /u));
      expect(document.body).not.toHaveTextContent(/violetorchid|token|account|the checkout|a cart/iu);
    }
    noTypedText();

    // Settled: the truth about each step, never the purpose; an unfinished step says so.
    view.rerender(<Conversation message={turn("complete", { working: true })} />);
    await screen.findByText("Finished");
    await userEvent.click(screen.getAllByRole("button", { name: /Activity/u })[0]!);
    await waitFor(() => expect(visibleText(browserRows().at(-1)!)).toBe("Click"));
    expect(within(browserRows().at(-1)!).getByText("interrupted")).toBeVisible();
    expect(document.body).not.toHaveTextContent(PURPOSE);
    // Finished: the header has no summary, so the open details carry it once.
    expect(session().querySelector(".browser-summary")).toBeNull();
    await userEvent.click(details());
    await within(session()).findByRole("list", { name: "Tabs in this conversation's group" });
    expect(Array.from(session().querySelectorAll(".browser-summary, .browser-note")).filter(node => node.textContent?.includes("Click: didn't finish"))).toHaveLength(1);
    await capture("feed-desktop-settled");
  });

  it.each([390, 360])("keeps every step and the session readable on a %ipx phone", async width => {
    await page.viewport(width, 844);
    if (width === 360) { await commands.emulateColorScheme("dark"); themed = true; }
    mockConsole(working());
    render(<Conversation message={turn("running", { working: true })} />);
    await card();
    await waitFor(() => expect(browserRows()).toHaveLength(7));
    await waitFor(() => expect(document.querySelector(".browser-card .browser-summary")).toHaveTextContent(`${PURPOSE}… · Example Shop checkout · shop.example`));
    for (const row of browserRows()) {
      const label = row.querySelector<HTMLElement>(".activity-row-label")!;
      // Long outcomes wrap on the line; nothing is cut off or moved into a larger copy.
      expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth + 1);
      expect(row.getBoundingClientRect().right).toBeLessThanOrEqual(width);
      const time = row.querySelector<HTMLElement>(".activity-row-time");
      if (time) expect(time.scrollWidth).toBeLessThanOrEqual(time.clientWidth);
    }
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    noTypedText();
    await capture(`feed-phone-${width}`);
    // The sheet covers the card, so it carries the summary once itself.
    await userEvent.click(details());
    const dialog = await screen.findByRole("dialog", { name: "Chrome on Mac: details" });
    await within(dialog).findByRole("list", { name: "Tabs in this conversation's group" });
    expect(Array.from(dialog.querySelectorAll(".browser-note")).filter(node => node.textContent?.includes(PURPOSE))).toHaveLength(1);
    expect(within(dialog).getByRole("button", { name: "Stop browser for this response" })).toBeVisible();
    await capture(`feed-phone-${width}-sheet`);
  });

  it("shows the whole session summary when the desktop card is open", async () => {
    await page.viewport(1280, 900);
    mockConsole(working());
    const title = "Example Shop checkout with a deliberately long synthetic title that keeps going past the width of the card header";
    vi.spyOn(api, "browserThread").mockResolvedValue({ ...detail, tabs: [{ ...detail.tabs[0]!, title }, detail.tabs[1]!] });
    render(<Conversation message={turn("running", { working: true })} />);
    await card();
    await userEvent.click(details());
    const summary = () => document.querySelector<HTMLElement>(".browser-card .browser-summary")!;
    await waitFor(() => expect(summary()).toHaveTextContent(title));
    // Its only copy on this surface: wrapped, never cut off.
    expect(document.querySelectorAll(".browser-card .browser-note")).toHaveLength(0);
    expect(summary().scrollWidth).toBeLessThanOrEqual(summary().clientWidth + 1);
    expect(summary().getBoundingClientRect().height).toBeGreaterThan(24);
    await capture("feed-desktop-long-summary");
  });

  it.each([320, 360])("keeps an isolated step's tags and duration clear at %ipx", async width => {
    await page.viewport(width, 720);
    if (width === 360) { await commands.emulateColorScheme("dark"); themed = true; }
    setSidePanelEmbedForTests(width === 320);
    mockConsole(status({ groups: [], handoffs: [] }));
    render(<Conversation message={turn("running", { isolated: true, isolatedShot: true })} />);
    expect(await card()).toHaveTextContent("Isolated browser");
    await waitFor(() => expect(browserRows()).toHaveLength(7));
    const row = browserRows().at(-1)!;
    expect(visibleText(row)).toBe("Took a screenshot");
    expect(within(row).getByText("Isolated")).toBeVisible();
    expect(within(row).getByText("Image kept")).toBeVisible();
    const label = row.querySelector<HTMLElement>(".activity-row-label")!.getBoundingClientRect();
    const tags = row.querySelector<HTMLElement>(".activity-row-tags")!.getBoundingClientRect();
    const time = row.querySelector<HTMLElement>(".activity-row-time")!;
    // The outcome keeps the width; the tags sit under it; the duration is whole and in its column.
    expect(label.width).toBeGreaterThan(width / 2);
    expect(tags.top).toBeGreaterThanOrEqual(label.bottom - 1);
    expect(time).toHaveTextContent("900ms");
    expect(time.scrollWidth).toBeLessThanOrEqual(time.clientWidth);
    for (const each of browserRows()) {
      const box = each.querySelector<HTMLElement>(".activity-row-label")!;
      expect(box.scrollWidth).toBeLessThanOrEqual(box.clientWidth + 1);
      expect(each.getBoundingClientRect().right).toBeLessThanOrEqual(width);
    }
    const rights = Array.from(document.querySelectorAll(".activity-row.is-browser .activity-row-time"), node => Math.round(node.getBoundingClientRect().right));
    expect(new Set(rights).size).toBe(1);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    noTypedText();
    await capture(`isolated-phone-${width}`);
  });

  it("reads the same in the dark desktop theme", async () => {
    await page.viewport(1280, 1000);
    await commands.emulateColorScheme("dark"); themed = true;
    mockConsole(working());
    render(<Conversation message={turn("running", { working: true })} />);
    await card();
    await waitFor(() => expect(browserRows()).toHaveLength(7));
    await waitFor(() => expect(document.querySelector(".browser-card .browser-summary")).toHaveTextContent(`${PURPOSE}… · Example Shop checkout`));
    await userEvent.click(details());
    await screen.findByRole("list", { name: "Tabs in this conversation's group" });
    const feed = browserRows()[0]!.closest(".activity-root")!;
    expect(getComputedStyle(feed).backgroundColor).not.toBe(getComputedStyle(document.body).backgroundColor);
    noTypedText();
    await capture("feed-desktop-dark");
  });

  it("holds the running mark still when motion is reduced", async () => {
    await commands.emulateReducedMotion("reduce"); reduced = true;
    mockConsole(working());
    render(<Conversation message={turn("running", { working: true })} />);
    await waitFor(() => expect(browserRows()).toHaveLength(7));
    const glyph = browserRows().at(-1)!.querySelector(".activity-row-glyph")!;
    expect(getComputedStyle(glyph).animationIterationCount).toBe("1");
  });
});
