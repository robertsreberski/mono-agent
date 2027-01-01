import { resetComposerDraft } from "./composer-draft";
import { composerEditor, composerValue } from "./test/composer-input";
import { useAui, useAuiState } from "@assistant-ui/react";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { flushSync } from "react-dom";
import { StrictMode, useEffect, useLayoutEffect, useRef, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cronChannelPath,
  SELECTED_AGENT_STORAGE_KEY,
  SELECTED_THREADS_STORAGE_KEY,
  ConsoleStoreProvider,
  useConsoleStore,
  threadBucketKey,
} from "./console-store";
import { createThreadPersistence } from "./thread-persistence";
import { WebRuntimeProvider } from "./runtime";
import { backgroundSubagentJob } from "./test/background-subagent-fixtures";
import { agentTurn, launchCall, parentMessage } from "./test/agent-group-fixtures";
import { agent, bootstrap, processJob, thread, uploadLimits } from "./test/fixtures";
import type { CronOverview, ProcessJobProjection, RestartOperation, RestartProposalPart, ThreadDetail, ThreadSummary, WebMessage } from "./types";
import "./styles.css";
import styles from "./styles.css?raw";

vi.mock("./api", async (importOriginal) => ({
  ...await importOriginal<typeof import("./api")>(),
  api: {
    bootstrap: vi.fn(),
    activeThreads: vi.fn(),
    thread: vi.fn(),
    threads: vi.fn(),
    messages: vi.fn(),
    createThread: vi.fn(),
    patchThread: vi.fn(),
    deleteThread: vi.fn(),
    patchAgent: vi.fn(),
    setAgentRunDefaults: vi.fn(),
    clearAgentRunDefaults: vi.fn(),
    agentSkills: vi.fn(),
    agentModels: vi.fn(),
    startTurn: vi.fn(),
    cancelTurn: vi.fn(),
    cronOverview: vi.fn(),
    cronRuns: vi.fn(),
    cronRun: vi.fn(),
    toolCallPart: vi.fn(),
    message: vi.fn(),
    restartFromProposal: vi.fn(),
    restartStatus: vi.fn(),
    latestAgentRestart: vi.fn().mockResolvedValue(null),
    threadIfChanged: vi.fn(),
    liveInput: vi.fn(),
    threadJob: vi.fn(),
    projects: vi.fn(),
    createProject: vi.fn(),
    patchProject: vi.fn(),
    deleteProject: vi.fn(),
    projectThreads: vi.fn(),
  },
}));

const renderReports = vi.hoisted(() => vi.fn());
vi.mock("./components/RenderErrorBoundary", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./components/RenderErrorBoundary")>();
  return {
    ...actual,
    RenderErrorBoundary: (props: ComponentProps<typeof actual.RenderErrorBoundary>) => (
      <actual.RenderErrorBoundary {...props} reporter={renderReports} />
    ),
  };
});

vi.mock("./notifications", () => ({ NotificationBell: () => null }));

import { api } from "./api";
import { App } from "./App";

class SyntheticEventSource {
  static latest: SyntheticEventSource | undefined;
  readonly url: string;
  readyState = 1;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    SyntheticEventSource.latest = this;
  }

  addEventListener(): void {}
  removeEventListener(): void {}
  close(): void {
    this.readyState = 2;
    if (SyntheticEventSource.latest === this) SyntheticEventSource.latest = undefined;
  }
}

const alphaThread = thread("alpha-thread", "alpha", {
  title: "Alpha thread",
  messageCount: 1,
});
const betaThread = thread("beta-thread", "beta", {
  title: "Beta thread",
  messageCount: 1,
});
const olderAlphaThread = thread("older-alpha-thread", "alpha", {
  title: "Older Alpha thread",
  messageCount: 1,
  updatedAt: "2026-09-07T08:00:00.000Z",
});
const cronThread = thread("cron-thread", "alpha", {
  title: "Cron daily report",
  trigger: { kind: "cron", jobId: "daily:report", configured: true },
  canSend: false,
  canUpload: false,
});

const detail = (summary: ThreadSummary, text: string): ThreadDetail => {
  const message: WebMessage = {
    id: `${summary.id}-message`,
    threadId: summary.id,
    role: "assistant",
    parts: [{ type: "text", text }],
    attachments: [],
    createdAt: "2026-09-08T08:00:00.000Z",
    updatedAt: "2026-09-08T08:00:00.000Z",
    status: "complete",
  };
  return { thread: summary, messages: [message] };
};

const persistence = createThreadPersistence();

const saveHydratedShell = async (
  listing: readonly ThreadSummary[],
  agents = [agent("alpha", { label: "Alpha" }), agent("beta", { label: "Beta" })],
) => {
  await persistence.save({
    entries: [],
    snapshot: {
      agents,
      console: { hostName: "test-host", displayName: "test-host", theme: "evergreen" },
      limits: uploadLimits,
      push: {
        applicationServerKey: "B".repeat(87),
        keyFingerprint: "test-fingerprint",
        serviceWorkerVersion: 2,
      },
    },
    bucket: {
      key: threadBucketKey("alpha", false),
      threads: listing,
      nextCursor: null,
    },
  });
};

/**
 * On a phone the console lands on the Dashboard, and the conversation is a
 * screen pushed over it. Until a row is tapped the transcript is on the
 * hidden screen: in the document, out of reach, and not visible.
 */
const chatRegion = (): HTMLElement => {
  const found = document.querySelector<HTMLElement>(".chat-region");
  if (!found) throw new Error("Expected one chat region");
  return found;
};
const conversationShowing = (): boolean =>
  document.querySelector(".chat-region")?.classList.contains("is-open") === true;

const expectEntrance = async (mobile: boolean) => {
  if (!mobile) return;
  await waitFor(() => expect(chatRegion()).toHaveAttribute("inert"));
};

/**
 * The conversation as the test can observe it. On a phone that is the screen
 * beneath unless a row has been tapped, so the assertion is presence there
 * and visibility on desktop -- what the store did is the same either way.
 */
const expectTranscript = async (text: string, mobile: boolean) => {
  const node = await screen.findByText(text);
  if (mobile && !conversationShowing()) expect(node).toBeInTheDocument();
  else expect(node).toBeVisible();
};

/** The composer's pending control, on whichever screen the conversation is. */
const loadingControl = () => screen.findByText("Loading conversation…", { selector: "button" });

/** The one navigation surface; on a phone, pop the conversation to reach it. */
const dashboard = async (mobile: boolean): Promise<HTMLElement> => {
  if (mobile && conversationShowing()) {
    await userEvent.click(screen.getByRole("button", { name: "Back to dashboard" }));
    await waitFor(() => expect(chatRegion()).toHaveAttribute("inert"));
  }
  return screen.findByRole("navigation", { name: "Dashboard" });
};

/**
 * Push the conversation by tapping its row, the way a phone gets there.
 *
 * Done means the screen has finished sliding in. Until its slide starts it
 * holds still off the right edge, which Playwright accepts as stable; in the
 * scaled test iframe it skips the frame hit check, so that click lands beside
 * the frame and is still reported as done.
 */
const enterConversation = async (title: string, mobile: boolean) => {
  if (!mobile || conversationShowing()) return;
  const surface = await dashboard(mobile);
  await userEvent.click(await within(surface).findByRole("button", { name: `Open ${title}` }));
  await waitFor(() => expect(chatRegion()).not.toHaveAttribute("inert"));
  await waitFor(() => expect(getComputedStyle(chatRegion()).transform).toBe("none"));
};

/**
 * The conversation surface's own failure, not the shell's toast: the real App
 * reports a mutation error in a toast that is also `role="alert"`.
 */
const conversationFailure = async (): Promise<HTMLElement> => {
  // By text: on a phone this may be on the hidden screen, and no accessible
  // name is computed for a hidden element.
  const heading = await screen.findByText("Conversation could not be loaded", { selector: "h2" });
  const alert = heading.closest<HTMLElement>('[role="alert"]');
  if (!alert) throw new Error("Expected the conversation failure to be an alert");
  return alert;
};

const waitForLiveConsole = async () => {
  expect(await screen.findByLabelText("Console connection: live")).toBeInTheDocument();
};

/**
 * Choosing an agent deliberately stays on the Dashboard -- the operator has
 * said where to look, not what to look at -- so the conversation that follows
 * is observed on the screen beneath until a row is tapped.
 */
const chooseAgent = async (label: string, mobile: boolean) => {
  const surface = await dashboard(mobile);
  await userEvent.click(within(surface).getByRole("button", { name: `${label}, online` }));
};

/** Checked wherever the Dashboard is: showing, or the screen beneath a pushed conversation. */
const expectNewConversationDisabled = async (mobile: boolean) => {
  if (mobile && conversationShowing()) {
    expect(document.querySelector(".new-thread-button")).toBeDisabled();
    return;
  }
  const surface = await dashboard(mobile);
  expect(within(surface).getByRole("button", { name: "New conversation" })).toBeDisabled();
};

beforeEach(async () => {
  await persistence.clearAll();
  vi.clearAllMocks();
  vi.mocked(api.bootstrap).mockReset();
  vi.mocked(api.thread).mockReset();
  vi.mocked(api.threads).mockReset();
  vi.mocked(api.createThread).mockReset();
  vi.mocked(api.cronOverview).mockReset();
  window.history.replaceState(null, "", "/");
  localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
  localStorage.setItem(SELECTED_THREADS_STORAGE_KEY, JSON.stringify({ alpha: alphaThread.id }));
  vi.stubGlobal("EventSource", SyntheticEventSource);
  vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
    [agent("alpha", { label: "Alpha" }), agent("beta", { label: "Beta" })],
    [alphaThread],
    alphaThread.id,
    { threadsSourceId: "alpha" },
  ));
  vi.mocked(api.thread).mockImplementation(async (threadId) => threadId === betaThread.id
    ? detail(betaThread, "Beta transcript")
    : detail(alphaThread, "Alpha transcript"));
  vi.mocked(api.activeThreads).mockResolvedValue({
    threads: [], total: 0, truncated: false, runningCounts: {},
  });
  vi.mocked(api.agentSkills).mockResolvedValue({ status: "unsupported", items: [] });
  vi.mocked(api.messages).mockResolvedValue({ messages: [] });
  vi.mocked(api.projects).mockResolvedValue([]);
  vi.mocked(api.projectThreads).mockResolvedValue({ threads: [] });
  vi.mocked(api.cronRuns).mockResolvedValue({ runs: [] });
});

afterEach(async () => {
  cleanup();
  expect(renderReports).not.toHaveBeenCalled();
  await persistence.clearAll();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

const referenceShots = import.meta.env.VITE_REFERENCE_SHOTS as string | undefined;

// Capture the real shell (including footer insets, model controls and toolbar)
// at 1 CSS px per pixel for comparison when the input implementation changes.
async function captureComposer(root: HTMLElement, state: string) {
  if (!referenceShots) return;
  if (!state.endsWith("-hover")) await commands.parkPointer();
  for (const scheme of ["light", "dark"] as const) {
    await commands.emulateColorScheme(scheme);
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    if (!["with-reference", "selected-open"].includes(state) && !state.startsWith("copy-") && !state.startsWith("open-")) {
      // Native autosize rounded fractional line boxes to whole CSS pixels.
      const phone = innerWidth === 390;
      const height = state === "capped-scroll" ? 180 : state === "multiline-wrapped" ? (phone ? 113 : 79) : (phone ? 39 : 37);
      const box = root.querySelector(".composer-input")!.getBoundingClientRect();
      const toolbar = root.querySelector(".composer-toolbar")!.getBoundingClientRect();
      expect(Math.round(box.height)).toBe(height);
      expect(box.width).toBe(phone ? 356 : 798);
      expect(box.bottom).toBe(toolbar.top);
      expect(toolbar.top).toBe(phone ? 795 : 739);
    }
    await page.elementLocator(root).screenshot({ path: `${referenceShots}/composer-${innerWidth}-${state}-${scheme}.png` });
  }
  await commands.emulateColorScheme(null);
}

it.each([{ width: 1280, height: 800 }, { width: 390, height: 844 }])(
  "keeps conversation references selectable, editable and navigable at $width", async ({ width, height }) => {
    resetComposerDraft();
    const shots = referenceShots;
    if (shots) await commands.prepareCapabilityScreenshots(true);
    await page.viewport(width, height);
    const current = thread("e0991829-d96e-48b0-b252-0496043c9662", "alpha", { title: "Spring planting plan", messageCount: 2 });
    const target = thread("b767ba48-049c-4107-8a11-22058763d286", "beta", { title: "Seed catalog", runState: { status: "running" } });
    const ref = `web:${target.id}`;
    const other = "web:ce043c84-ba26-42a1-85db-7de46b2e68f4";
    const text = `Compare ${ref} with ${other}.`;
    const answer = detail(current, `The **spring varieties** are listed in \`${ref}\`. I can use those for the garden plan.`);
    localStorage.setItem(SELECTED_THREADS_STORAGE_KEY, JSON.stringify({ alpha: current.id }));
    const activeThreads = { threads: [target], total: 1, truncated: false, runningCounts: { beta: 1 } };
    vi.mocked(api.bootstrap).mockResolvedValue({
      ...bootstrap([agent("alpha", { label: "Atlas" }), agent("beta", { label: "Grove" })], [current], current.id),
      activeThreads,
    });
    vi.mocked(api.activeThreads).mockResolvedValue(activeThreads);
    vi.mocked(api.threads).mockResolvedValue({ threads: [target] });
    vi.mocked(api.thread).mockImplementation(async id => id === target.id ? detail(target, "Catalog opened") : {
      thread: current, messages: [
        { ...answer.messages[0]!, id: "garden-question", role: "user", parts: [{ type: "text", text }] },
        ...answer.messages,
      ],
    });
    const root = document.createElement("div");
    root.id = "root";
    document.body.append(root);
    const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    try {
      render(<ConsoleStoreProvider><WebRuntimeProvider><App /></WebRuntimeProvider></ConsoleStoreProvider>, { container: root });
      await waitForLiveConsole();
      await enterConversation(current.title, width < 900);
      const panel = within(chatRegion());
      const fallback = await panel.findByRole("note", { name: "Conversation ce043c84" });
      expect(fallback).toHaveAttribute("title", other);
      const paragraph = fallback.closest("p")!;
      const selection = window.getSelection()!;
      selection.selectAllChildren(paragraph);
      expect(selection.toString()).toBe(text);
      selection.removeAllRanges();

      const input = panel.getByRole("combobox", { name: "Message" });
      if (shots) await commands.emulateReducedMotion("reduce");
      input.blur();
      expect(composerValue(input)).toBe("");
      await captureComposer(root, "empty");
      // Outside editable controls, slash is the App shortcut to focus, not text.
      await userEvent.keyboard("/");
      expect(input).toHaveFocus();
      expect(composerValue(input)).toBe("");
      if (shots) {
        await captureComposer(root, "focused");
        await userEvent.fill(input, "Plan the garden.\nCompare the spring beds along the north wall with the sunny border and leave enough space for herbs, flowers and a path to the shed.");
        await captureComposer(root, "multiline-wrapped");
        await userEvent.fill(input, Array.from({ length: 18 }, (_, i) => `Notes for bed ${i + 1}`).join("\n"));
        input.scrollTop = input.scrollHeight;
        expect(input.scrollTop).toBeGreaterThan(0);
        await captureComposer(root, "capped-scroll");
        await userEvent.fill(input, "/");
        await panel.findByRole("listbox", { name: "Commands" });
        await captureComposer(root, "popover-open");
      }
      await userEvent.fill(input, `Use ${ref.slice(0, -1)}`);
      await userEvent.keyboard(ref.slice(-1));
      const composerChip = () => within(input).findByText(target.title);
      expect(await composerChip()).toBeVisible();
      expect(composerEditor(input).getSelection().start).toBe(`Use ${ref}`.length + 1);
      expect(input).toHaveFocus();
      await userEvent.keyboard("for the north bed.");
      expect(composerValue(input)).toBe(`Use ${ref} for the north bed.`);
      composerEditor(input).setSelection({ start: 4, end: 4 });
      await userEvent.keyboard("only");
      expect(input.querySelector(".composer-reference")).toHaveTextContent(target.title);
      expect(composerEditor(input).getSelection().start).toBe(8);
      expect(composerValue(input)).toBe(`Use only ${ref} for the north bed.`);
      expect(await composerChip()).toBeVisible();
      expect(document.documentElement.scrollWidth).toBe(width);
      const button = panel.getByRole("button", { name: "Copy conversation reference" });
      await captureComposer(root, "with-reference");
      if (shots) {
        expect(button.getBoundingClientRect().width).toBe(matchMedia("(pointer: coarse)").matches ? 44 : 30);
        await captureComposer(root, "copy-idle");
        await userEvent.hover(button);
        await captureComposer(root, "copy-hover");
        await commands.parkPointer();
      }
      button.focus();
      await captureComposer(root, "copy-focus");
      await userEvent.keyboard("{Enter}");
      expect(copy).toHaveBeenCalledWith(`web:${current.id}`);
      expect(await panel.findByText("Reference copied")).toHaveAttribute("role", "status");
      expect(button).toHaveAttribute("data-feedback", "Copied");
      await captureComposer(root, "copy-copied");
      const fallbackCopy = vi.spyOn(document, "execCommand").mockReturnValue(false);
      try {
        copy.mockRejectedValueOnce(new Error("Clipboard denied"));
        await userEvent.keyboard("{Enter}");
        await panel.findByText("Copy failed");
        expect(button).toHaveAttribute("data-feedback", "Copy failed");
        await captureComposer(root, "copy-failed");
      } finally { fallbackCopy.mockRestore(); }
      if (shots) await waitFor(() => expect(button).not.toHaveAttribute("data-feedback"));

      await userEvent.fill(input, `${"Notes\n".repeat(18)}${ref}`);
      input.scrollTop = input.scrollHeight;
      expect(input.scrollTop).toBeGreaterThan(0);
      expect(vi.mocked(api.thread).mock.calls.every(([id]) => id === current.id)).toBe(true);
      await userEvent.click(await composerChip());
      expect(vi.mocked(api.thread).mock.calls.every(([id]) => id === current.id)).toBe(true);
      const open = await panel.findByRole("button", { name: `Open ${target.title}` });
      await waitFor(() => expect(input).toHaveAttribute("data-scrolled"));
      await captureComposer(root, "selected-open");
      if (shots) {
        await userEvent.hover(open);
        await captureComposer(root, "open-hover");
      }
      await userEvent.keyboard("{Tab}");
      expect(open).toHaveFocus();
      await captureComposer(root, "open-focus");
      await userEvent.keyboard("{Enter}");
      await panel.findByText("Catalog opened");
      if (shots) {
        await panel.findByRole("button", { name: "Stop response" });
        await captureComposer(root, "running");
      }
    } finally {
      if (shots) {
        await commands.emulateColorScheme(null);
        await commands.emulateReducedMotion(null);
      }
      copy.mockRestore();
      cleanup();
      root.remove();
    }
  },
  referenceShots ? 30_000 : undefined,
);

describe("viewport shell", () => {
  it("keeps Send in a resized side panel even when dynamic viewport units retain the previous height", async () => {
    // The test runner is itself an iframe. Model the 81px panel bar outside
    // it and freeze only the stylesheet's viewport measurement, not layout.
    await page.viewport(320, 639);
    const root = document.createElement("div");
    root.id = "root";
    document.body.append(root);
    const frozen = document.createElement("style");
    document.head.append(frozen);
    const html = document.documentElement;
    html.dataset.embed = "sidepanel";
    try {
      render(<ConsoleStoreProvider><WebRuntimeProvider><App /></WebRuntimeProvider></ConsoleStoreProvider>, { container: root });
      await waitForLiveConsole();
      await enterConversation(alphaThread.title, true);
      const send = await screen.findByRole("button", { name: "Send message" });
      await waitFor(() => expect(getComputedStyle(chatRegion()).transform).toBe("none"));
      for (const [previous, height] of [[639, 459], [459, 639]] as const) {
        frozen.textContent = styles.replaceAll("100dvh", `${previous}px`);
        await page.viewport(320, height);
        await waitFor(() => expect(window.innerHeight).toBe(height));
        const box = send.getBoundingClientRect();
        expect(box.bottom).toBeLessThanOrEqual(height);
        expect(box.top).toBeGreaterThan(0);
        for (const node of [html, document.body, root, root.querySelector(".app-shell")!, chatRegion()]) {
          expect([node.getBoundingClientRect().height, node.scrollWidth, node.scrollHeight]).toEqual([height, 320, height]);
        }
      }
    } finally {
      cleanup();
      delete html.dataset.embed;
      frozen.remove();
      root.remove();
    }
  });

  it.each([{ width: 1440, height: 900 }, { width: 390, height: 844 }])("keeps the right scrollers at $width", async ({ width, height }) => {
    await page.viewport(width, height);
    const mobile = width < 900;
    const left = mobile ? 0 : 340;
    const root = document.createElement("div");
    root.id = "root";
    document.body.append(root);
    const shots = import.meta.env.VITE_VIEWPORT_SHIFT_SHOTS as string | undefined;
    const get = <T extends HTMLElement = HTMLElement>(selector: string) => {
      const node = root.querySelector<T>(selector);
      if (!node) throw new Error(`Missing ${selector}`);
      return node;
    };
    const checkBox = (node: HTMLElement, stage: string, x: number, w: number) => {
      const box = node.getBoundingClientRect();
      expect.soft([box.left, box.top, box.width, box.height], stage).toEqual([x, 0, w, height]);
    };
    const checkShell = (stage: string) => {
      expect.soft([window.scrollX, window.scrollY], `${stage}: document`).toEqual([0, 0]);
      for (const node of [document.documentElement, document.body, root, get(".app-shell"), chatRegion(), get(".chat-panel")]) {
        expect.soft([node.scrollLeft, node.scrollTop], `${stage}: ${node.className || node.id || node.tagName}`).toEqual([0, 0]);
      }
      checkBox(get(".app-shell"), `${stage}: shell box`, 0, width);
      // Unlike the sliding chat, the Dashboard never moves inside this grid.
      checkBox(get(".dashboard-panel"), `${stage}: Dashboard box`, 0, mobile ? width : left);
    };
    const openPalette = async () => {
      await userEvent.keyboard("{Control>}k{/Control}");
      await waitFor(() => expect(screen.getByRole("textbox", { name: "Search commands" })).toHaveFocus());
      checkShell("palette open");
    };
    const checkSettings = async (stage: string) => {
      await screen.findByRole("navigation", { name: "Settings" });
      const settings = get(".settings-region");
      await waitFor(() => expect(settings.getBoundingClientRect().left).toBe(left));
      const chat = chatRegion();
      expect(chat).toHaveAttribute("inert");
      if (!mobile) checkBox(chat, `${stage}: hidden chat stays in the right cell`, left, width - left);
      checkBox(settings, `${stage}: settings box`, left, width - left);
      checkShell(stage);
    };
    const closeSettings = async () => {
      await userEvent.click(screen.getByRole("button", { name: mobile ? "Back from settings" : "Close settings" }));
      await waitFor(() => expect(root.querySelector(".settings-region")).toBeNull());
      checkShell("settings close");
    };
    const notes = Array.from({ length: 20 }, (_, i) => parentMessage(`garden-note-${i}`, i,
      [{ type: "text", text: `Garden note ${i + 1}: Review the sowing dates for the spring plots.` }], alphaThread.id));
    const job = agentTurn("garden-plan", "garden-helper", notes.length, { threadId: alphaThread.id, summary: "Draft a planting calendar" });
    const jobs = parentMessage("garden-jobs", notes.length, [{ type: "process-job", job }], alphaThread.id);
    vi.mocked(api.threadJob).mockImplementation(() => new Promise(() => undefined));
    vi.mocked(api.thread).mockImplementation(async (id) => id === alphaThread.id ? { thread: alphaThread, messages: [...notes, jobs] }
      : id === betaThread.id ? detail(betaThread, "Beta garden transcript") : detail(olderAlphaThread, "Earlier garden transcript"));
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
      [agent("alpha", { label: "Alpha" }), agent("beta", { label: "Beta" })],
      [alphaThread, olderAlphaThread], alphaThread.id, { threadsSourceId: "alpha" },
    ));
    vi.mocked(api.threads).mockResolvedValue({ threads: [betaThread] });
    try {
      if (shots) await commands.emulateColorScheme("dark");
      render(<ConsoleStoreProvider><WebRuntimeProvider><App /></WebRuntimeProvider></ConsoleStoreProvider>, { container: root });
      await waitForLiveConsole();
      await screen.findByText(/Garden note 20:/u);
      checkShell("startup");

      await enterConversation(alphaThread.title, mobile);
      // Assert before waiting for the transition: the old shell scrolled on
      // focus and clamped back to zero once the offscreen overflow disappeared.
      checkShell("enter conversation during slide");
      if (mobile && shots) {
        const slide = chatRegion().getAnimations().find((animation) => animation instanceof CSSTransition && animation.transitionProperty === "transform");
        if (!slide) throw new Error("Phone chat did not slide");
        slide.pause();
        slide.currentTime = 80;
        await page.elementLocator(root).screenshot({ path: `${shots}/phone-slide.png` });
        slide.play();
      }
      await waitFor(() => expect(getComputedStyle(chatRegion()).transform).toBe("none"));
      checkBox(chatRegion(), "conversation at rest", left, width - left);
      checkShell("enter conversation settled");

      const viewport = get(".thread-viewport");
      const atLatest = () => expect(Math.abs(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop)).toBeLessThanOrEqual(1);
      await waitFor(atLatest);
      expect(viewport.scrollTop).toBeGreaterThan(0);
      viewport.scrollTop = 0;
      await userEvent.click(await screen.findByRole("button", { name: "Scroll to latest message" }));
      await waitFor(atLatest);
      checkShell("jump to latest");

      const shelf = screen.getByRole("button", { name: /^Background jobs/u });
      await userEvent.click(shelf);
      expect(shelf).toHaveAttribute("aria-expanded", "true");
      checkShell("job shelf open");
      await userEvent.click(shelf);
      expect(shelf).toHaveAttribute("aria-expanded", "false");
      checkShell("job shelf close");

      const composer = get(".composer-input");
      await userEvent.keyboard("/");
      expect(composer).toHaveFocus();
      checkShell("composer shortcut");
      await openPalette();
      await userEvent.click(screen.getByRole("option", { name: /Focus message composer/u }));
      await waitFor(() => expect(composer).toHaveFocus());
      checkShell("palette focuses composer");

      // Enter Settings over a mounted conversation, then use the Dashboard
      // entry as well. On mobile these have different underlying screens.
      await openPalette();
      await userEvent.click(screen.getByRole("option", { name: "Agent settings · Alpha" }));
      await checkSettings("settings from palette");
      await closeSettings();
      const surface = await dashboard(mobile);
      checkShell("return to Dashboard");
      await userEvent.click(within(surface).getByRole("button", { name: "Settings" }));
      await checkSettings("settings from Dashboard");
      if (shots) await page.elementLocator(root).screenshot({ path: `${shots}/${mobile ? "phone" : "desktop"}-settings.png` });
      await closeSettings();

      await userEvent.click(within(surface).getByRole("button", { name: "New" }));
      const sheet = await screen.findByRole("dialog", { name: "New project" });
      await waitFor(() => expect(within(sheet).getByRole("button", { name: "Cancel" })).toHaveFocus());
      checkShell("project sheet open");
      await userEvent.click(within(sheet).getByRole("button", { name: "Cancel" }));
      expect(sheet).not.toBeInTheDocument();
      checkShell("project sheet close");

      await userEvent.click(within(surface).getByRole("button", { name: `Open ${olderAlphaThread.title}` }));
      await screen.findByText("Earlier garden transcript");
      checkShell("conversation switch");
      await chooseAgent("Beta", mobile);
      await expectTranscript("Beta garden transcript", mobile);
      checkShell("agent switch");
    } finally {
      cleanup();
      root.remove();
      if (shots) await commands.emulateColorScheme(null);
    }
  });
});

describe("live background jobs in the real chat layout", () => {
  it.each([{ width: 1920, height: 1024 }, { width: 390, height: 844 }])("holds the dock through live shelf updates at $width", async ({ width, height }) => {
    await page.viewport(width, height);
    const active = { ...alphaThread, runState: { id: "live-fixture", status: "running" as const } };
    const atNow = new Date(Date.now() - 3_000).toISOString();
    const base = processJob();
    const origin = { ...base.origin, conversationId: `web:${active.id}`, historyBoundary: `web:${active.id}` };
    const tail = (lines: number) => Array.from({ length: lines }, (_, index) => `Inspected seed tray ${index + 1}`).join("\n");
    const command = (lines: number, jobId = "seed-index") => processJob({
      tool: "Bash", jobId, state: "running", summary: `Review planting labels (${jobId})`, origin,
      timestamps: { ...base.timestamps, admittedAt: atNow, startedAt: atNow, completedAt: null },
      exitCode: null, durationMs: null, output: { ...base.output, stdoutBytes: tail(lines).length, preview: tail(lines) },
    });
    const group = Array.from({ length: 5 }, (_, i) => agentTurn(`garden-turn-${i}`, "garden-helper", i, {
      threadId: active.id, tool: "AgentManage", summary: `Review plot ${i + 1}`,
      ...(i < 4 ? { durationMinutes: 1 } : {}),
    }));
    const runningChild = group[4]!;
    const baseProgress = backgroundSubagentJob().subagentProgress!;
    const progress = (count: number) => ({
      ...runningChild,
      subagentProgress: { ...baseProgress, revision: count, toolCalls: count, recent: baseProgress.recent.slice(0, count) },
    });
    const history = Array.from({ length: 50 }, (_, index) => processJob({ jobId: `history-${index}`, origin,
      summary: `Review garden plot ${index + 1}`, state: index % 2 ? "failed" : "succeeded", exitCode: index % 2 }));
    const prompt = "Compare the planting calendars for the synthetic garden plots.\n".repeat(16).trim();
    const launch = (job: (typeof group)[number], i: number) => launchCall(job, { id: "garden-helper", message: `${prompt}\nStep ${i + 1}`, background: true });
    const stock = [...history, command(4, "tray-review"), command(18), ...group.slice(0, 4), progress(15)];
    const cards = parentMessage("live-cards", 5, stock.map((job) => ({ type: "process-job", job })), active.id);
    const foreground = { ...parentMessage("garden-reply", 7, [{ type: "reasoning", text: "Reviewing garden fixture" }], active.id), status: "running" as const };
    const messages = [
      ...Array.from({ length: 16 }, (_, i) => parentMessage(`garden-note-${i}`, i - 16,
        [{ type: "text", text: `Synthetic garden fixture note ${i + 1}. ${prompt.slice(0, 200)}` }], active.id)),
      parentMessage("live-launch", 0, group.map(launch), active.id), cards, foreground,
    ];
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([agent("alpha", { label: "Alpha" })], [active], active.id));
    vi.mocked(api.thread).mockResolvedValue({ thread: active, messages });
    const release = new Map<string, (job: ProcessJobProjection) => void>();
    vi.mocked(api.threadJob).mockImplementation((_thread, jobId) => new Promise((resolve) => release.set(jobId, resolve)));
    const root = document.createElement("div");
    root.id = "root";
    document.body.append(root);
    const frames = async () => {
      for (let frame = 0; frame < 4; frame += 1) await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    };
    const get = <T extends HTMLElement = HTMLElement>(selector: string) => {
      const node = root.querySelector<T>(selector);
      if (!node) throw new Error(`Missing ${selector}`);
      return node;
    };
    const click = async (target: HTMLElement) => { await userEvent.click(target); await frames(); };
    try {
      render(
        <ConsoleStoreProvider><WebRuntimeProvider><App /></WebRuntimeProvider></ConsoleStoreProvider>,
        { container: root },
      );
      await enterConversation(active.title, width < 900);
      await waitForLiveConsole();
      await screen.findByText(/Synthetic garden fixture note 16/u);
      await waitFor(() => expect(release.has(runningChild.jobId) && release.has("seed-index")).toBe(true));
      const viewport = get(".thread-viewport");
      const shelf = get(".process-job-stack");
      const body = get(".process-job-stack-body");
      const footer = get(".thread-footer");
      const composer = get(".composer-root");
      const directory = import.meta.env.VITE_JOB_DOCK_LIVE_SHOTS as string | undefined;
      let openedViewport: { top: number; height: number } | undefined;
      const sample = (name: string) => {
        const ancestors = [];
        for (let el: HTMLElement | null = shelf; el !== null; el = el.parentElement) {
          const css = getComputedStyle(el);
          ancestors.push({
            name: el.className || el.id || el.tagName, overflow: css.overflowY,
            top: el.scrollTop, client: el.clientHeight, extent: el.scrollHeight,
          });
        }
        const footerBottom = footer.getBoundingClientRect().bottom;
        const composerBottom = composer.getBoundingClientRect().bottom;
        if (directory) console.log(width, name, JSON.stringify({
          footerBottom, composerBottom, ancestors, bodyTop: body.scrollTop,
          visualViewport: [visualViewport?.height, visualViewport?.offsetTop, scrollY],
          historyCountParent: shelf.querySelector(".process-job-stack-history-row .sr-only") instanceof HTMLElement
            ? shelf.querySelector<HTMLElement>(".process-job-stack-history-row .sr-only")?.offsetParent?.className
            : null,
        }));
        expect.soft(Math.abs(footerBottom - height), `${name}: footer bottom`).toBeLessThanOrEqual(1);
        const padding = Number.parseFloat(getComputedStyle(footer).paddingBottom);
        expect.soft(Math.abs(composerBottom - (height - padding)), `${name}: composer bottom`).toBeLessThanOrEqual(1);
        expect.soft(footer.scrollHeight - footer.clientHeight, `${name}: overflow below the dock`).toBeLessThanOrEqual(1);
        for (const { name: ancestor, overflow, top } of ancestors) {
          if (overflow === "hidden" || overflow === "clip") expect.soft(top, `${name}: ${ancestor} scrolled`).toBe(0);
        }
        if (openedViewport !== undefined) {
          expect.soft(Math.abs(viewport.scrollTop - openedViewport.top), `${name}: transcript scrolled`).toBeLessThanOrEqual(1);
          expect.soft(Math.abs(viewport.scrollHeight - openedViewport.height), `${name}: transcript extent`).toBeLessThanOrEqual(1);
        }
      };
      sample("initial");
      await click(screen.getByRole("button", { name: /^Background jobs/u }));
      sample("open shelf");
      const commandCard = [...root.querySelectorAll<HTMLDetailsElement>(".process-job-card[data-kind='command']")].find((node) => node.innerText.includes("seed-index"))!;
      await click(commandCard.querySelector("summary")!);
      sample("open Bash");
      // The shelf can take up transcript space until this disclosure fills it.
      // Further disclosures and live updates must not move or grow the transcript.
      const cap = Math.min(height * 0.4, width < 900 ? 300 : 360);
      expect(Math.abs(shelf.getBoundingClientRect().height - cap)).toBeLessThanOrEqual(1);
      openedViewport = { top: viewport.scrollTop, height: viewport.scrollHeight };
      const elapsedText = commandCard.querySelector(".process-job-time")!.textContent;
      await click(get(".process-job-group > summary"));
      sample("open group");
      const call = [...root.querySelectorAll<HTMLButtonElement>("button.process-job-call-head")].filter((node) => !node.closest("[hidden]")).at(-1)!;
      await click(call);
      sample("open call");
      const newCard = get<HTMLDetailsElement>(".process-job-card[data-kind='agent'].is-running");
      await click(newCard.querySelector("summary")!);
      const out = commandCard.querySelector<HTMLElement>(".process-job-output")!;
      const rail = newCard.querySelector<HTMLElement>(".process-job-subagent-progress")!;
      const callText = call.parentElement!.querySelector<HTMLElement>(".process-job-call-full")!;
      expect(call).toHaveAttribute("aria-expanded", "true");
      expect(callText.scrollHeight).toBeGreaterThan(callText.clientHeight);
      await click(callText);
      sample("expanded card, call and child rail");
      const tick = async (lines: number, calls: number) => {
        const prior = [out.scrollTop, rail.scrollTop];
        await act(async () => {
          for (const job of [command(lines), progress(calls)]) {
            const reply = release.get(job.jobId)!;
            release.delete(job.jobId);
            reply(job);
          }
        });
        await frames();
        expect(out).toHaveTextContent(`Inspected seed tray ${lines}`);
        expect(rail).toHaveTextContent(`module-${calls - 1}.ts`);
        if (directory) console.log(width, "inner tails", JSON.stringify({ prior, after: [out.scrollTop, rail.scrollTop] }));
        for (const [index, panel] of [out, rail].entries()) {
          expect(panel.scrollTop).toBeGreaterThan(prior[index]!);
          expect(Math.abs(panel.scrollHeight - panel.clientHeight - panel.scrollTop)).toBeLessThanOrEqual(1);
        }
        sample(`poll tail ${lines} / child progress ${calls}`);
      };
      await tick(28, 26);
      // A true elapsed-time tick and the next request from each real polling loop.
      await waitFor(() => expect(release.has(runningChild.jobId) && release.has("seed-index")).toBe(true));
      await tick(42, 44);
      await waitFor(() => expect(commandCard.querySelector(".process-job-time")!.textContent).not.toBe(elapsedText));
      expect(document.activeElement).toBe(callText);
      const next = agentTurn("garden-next", "garden-helper", 6, { threadId: active.id, tool: "AgentManage" });
      const nextCards: WebMessage = {
        ...cards, seq: 2, updatedAt: new Date().toISOString(),
        parts: [...cards.parts, { type: "process-job", job: next }],
      };
      vi.mocked(api.message).mockResolvedValue(nextCards);
      await act(async () => SyntheticEventSource.latest?.onmessage?.(new MessageEvent("message", { data: JSON.stringify({
        id: "garden-event-1", version: 1, type: "message.changed", at: new Date().toISOString(),
        threadId: active.id, payload: { messageId: cards.id },
      }) })));
      await waitFor(() => expect(get(".process-job-group")).toHaveTextContent("6 turns"));
      await frames();
      sample("event next agent turn");
      const historyButton = screen.getByRole("button", { name: "Background job history" });
      expect(historyButton).toHaveAccessibleDescription(/50 finished/u);
      await click(historyButton);
      expect(historyButton).toHaveAttribute("aria-pressed", "true");
      sample("expanded history");
      await click(call);
      await click(call);
      sample("reopened call with history");
      if (directory) {
        // Frame the open running command inside the shelf for the opt-in capture.
        body.scrollTop += commandCard.getBoundingClientRect().top - body.getBoundingClientRect().top - 40;
        await frames();
        await page.elementLocator(root).screenshot({ path: `${directory}/synthetic-${width}-card-open.png` });
      }
    } finally {
      cleanup();
      root.remove();
    }
  }, 15_000);
});

describe("background jobs in the real chat layout", () => {
  it.each([
    { width: 1920, height: 1024, label: "desktop" },
    { width: 390, height: 844, label: "mobile" },
    { width: 390, height: 844, label: "mobile-keyboard", visualHeight: 500 },
  ])("fits row disclosures to the background jobs shelf cap at $label size", async ({ width, height, label, visualHeight }) => {
    await page.viewport(width, height);
    const turn = agentTurn("garden-plan", "garden-helper", 1, { threadId: alphaThread.id, summary: "Draft a planting calendar" });
    const historyJobs = Array.from({ length: 12 }, (_, i) => processJob({
      jobId: `seed-tray-${i + 1}`, summary: `Review seed tray ${i + 1}`, state: "succeeded", origin: turn.origin,
    }));
    const prompt = "Compare the spring sowing dates for peas, radishes and lettuce. List early and late options for each crop, and explain how to adjust the dates if the weather stays cool. Include one row per crop and finish with a list of the garden supplies needed.";
    vi.mocked(api.thread).mockResolvedValue({
      thread: alphaThread,
      messages: [
        parentMessage("garden-launch", 0, [
          { type: "text", text: "Synthetic garden fixture: The planting guide is in progress." },
          launchCall(turn, { prompt, persist: true, background: true }),
        ], alphaThread.id),
        parentMessage("garden-jobs", 1, [turn, ...historyJobs].map((job) => ({ type: "process-job", job })), alphaThread.id),
      ],
    });
    vi.mocked(api.threadJob).mockImplementation(() => new Promise(() => undefined));

    const root = document.createElement("div");
    root.id = "root";
    document.body.append(root);
    const shots = visualHeight === undefined ? import.meta.env.VITE_JOB_DOCK_SHOTS as string | undefined : undefined;
    try {
      if (shots) await commands.emulateColorScheme("dark");
      render(
        <ConsoleStoreProvider><WebRuntimeProvider><App /></WebRuntimeProvider></ConsoleStoreProvider>,
        { container: root },
      );
      const mobile = width < 900;
      await enterConversation(alphaThread.title, mobile);
      await waitForLiveConsole();
      expect(await screen.findByText(/Synthetic garden fixture/u)).toBeVisible();
      const get = <T extends HTMLElement = HTMLElement>(selector: string) => {
        const node = root.querySelector<T>(selector);
        if (!node) throw new Error(`Missing ${selector}`);
        return node;
      };
      const shelf = get(".process-job-stack");
      const shelfBody = get(".process-job-stack-body");
      const footer = get(".thread-footer");
      const viewport = get(".thread-viewport");
      const composer = get(".composer-root");
      const column = get(".message-column");
      const frames = async () => {
        for (let frame = 0; frame < 4; frame += 1) await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      };
      const click = async (target: HTMLElement) => { await userEvent.click(target); await frames(); };
      // Synthetic keyboard geometry: exercise the reduced shell box the
      // visual viewport tracker applies, without pretending to open an OS keyboard.
      if (visualHeight !== undefined) {
        document.documentElement.classList.add("keyboard-viewport");
        document.documentElement.style.setProperty("--app-viewport-height", `${visualHeight}px`);
        document.documentElement.style.setProperty("--app-viewport-top", "0px");
        await frames();
      }
      const dockBottom = visualHeight ?? height;
      const cap = Math.min(dockBottom * 0.4, mobile ? 300 : 360);
      const inspect = (state: string) => {
        const footerBox = footer.getBoundingClientRect();
        const padding = Number.parseFloat(getComputedStyle(footer).paddingBottom);
        const geometry = {
          composerBottom: composer.getBoundingClientRect().bottom,
          transcriptHeight: column.getBoundingClientRect().height,
          exposedTranscript: footerBox.top - viewport.getBoundingClientRect().top,
          transcriptTop: viewport.scrollTop,
          shelfHeight: shelf.getBoundingClientRect().height,
        };
        expect.soft(Math.abs(footerBox.bottom - dockBottom), `${state}: footer bottom`).toBeLessThanOrEqual(1);
        expect.soft(Math.abs(geometry.composerBottom - (dockBottom - padding)), `${state}: composer bottom`).toBeLessThanOrEqual(1);
        expect.soft(footer.scrollHeight - footer.clientHeight, `${state}: overflow below the dock`).toBeLessThanOrEqual(1);
        expect.soft(geometry.shelfHeight, `${state}: shelf cap`).toBeLessThanOrEqual(cap + 1);
        for (let node: HTMLElement | null = shelf; node; node = node.parentElement) {
          const overflow = getComputedStyle(node).overflowY;
          if (overflow === "hidden" || overflow === "clip") {
            expect.soft(node.scrollTop, `${state}: ${node.className || node.id || node.tagName} scrolled`).toBe(0);
          }
        }
        return geometry;
      };
      const unchangedAtCap = (before: ReturnType<typeof inspect>, state: string) => {
        const after = inspect(state);
        for (const key of ["composerBottom", "transcriptHeight", "exposedTranscript", "transcriptTop", "shelfHeight"] as const) {
          expect.soft(Math.abs(before[key] - after[key]), `${state}: ${key}`).toBeLessThanOrEqual(1);
        }
      };

      inspect("collapsed shelf");
      await click(screen.getByRole("button", { name: /^Background jobs/u }));
      const group = get<HTMLDetailsElement>(".process-job-group");
      const summary = get(".process-job-group > summary");
      const history = screen.getByRole("button", { name: "Background job history" });
      const sparse = inspect("one job and History");
      if (shots) await page.elementLocator(root).screenshot({ path: `${shots}/synthetic-${label}-sparse.png` });
      expect(root.querySelectorAll(".process-job-stack-item:not([hidden])")).toHaveLength(1);
      expect(history).toBeVisible();
      expect(history).toHaveAttribute("aria-pressed", "false");
      expect.soft(sparse.shelfHeight, "sparse shelf stays below the cap").toBeLessThan(cap - (visualHeight === undefined ? 40 : 0));
      const bodyPadding = Number.parseFloat(getComputedStyle(shelfBody).paddingBottom);
      const bodyContent = get(".process-job-stack-list").getBoundingClientRect().height + bodyPadding;
      expect.soft(Math.abs(shelfBody.clientHeight - bodyContent), "sparse body hugs its content").toBeLessThanOrEqual(1);

      await click(summary);
      expect(group.open).toBe(true);
      const expanded = inspect("open agent row");
      expect.soft(expanded.shelfHeight, "row disclosure grows the shelf").toBeGreaterThan(sparse.shelfHeight);
      expect.soft(expanded.exposedTranscript, "growing shelf takes space from the transcript").toBeLessThan(sparse.exposedTranscript);

      await click(history);
      expect(history).toHaveAttribute("aria-pressed", "true");
      const capped = inspect("open History");
      expect(Math.abs(capped.shelfHeight - cap)).toBeLessThanOrEqual(1);
      expect(shelfBody.scrollHeight).toBeGreaterThan(shelfBody.clientHeight);
      const beforeCall = shelfBody.scrollHeight;
      const call = get("button.process-job-call-head");
      await click(call);
      expect(call).toHaveAttribute("aria-expanded", "true");
      expect(shelfBody.scrollHeight).toBeGreaterThan(beforeCall);
      unchangedAtCap(capped, "open call at cap");

      const previousShelfTop = shelfBody.scrollTop;
      shelfBody.scrollTop = shelfBody.scrollHeight;
      await frames();
      expect(shelfBody.scrollTop).toBeGreaterThan(previousShelfTop);
      unchangedAtCap(capped, "scroll shelf body");
      if (shots) await page.elementLocator(root).screenshot({ path: `${shots}/synthetic-${label}-capped.png` });

      await click(call);
      expect(call).toHaveAttribute("aria-expanded", "false");
      unchangedAtCap(capped, "close call at cap");
      await click(history);
      inspect("close History");
      await click(summary);
      expect(group.open).toBe(false);
      expect(Math.abs(inspect("close agent row").shelfHeight - sparse.shelfHeight)).toBeLessThanOrEqual(1);
    } finally {
      if (visualHeight !== undefined) {
        document.documentElement.classList.remove("keyboard-viewport");
        document.documentElement.style.removeProperty("--app-viewport-height");
        document.documentElement.style.removeProperty("--app-viewport-top");
      }
      cleanup();
      root.remove();
      if (shots) await commands.emulateColorScheme(null);
    }
  });
});

describe("conversation switching through the real Chromium store and runtime", () => {
  it.each([
    { width: 1_280, height: 800, label: "desktop" },
    { width: 390, height: 844, label: "mobile" },
  ])("shows pending creation before the create response at $label size", async ({ width, height, label }) => {
    await page.viewport(width, height);
    const mobile = label === "mobile";
    let resolveCreate!: (value: ThreadSummary) => void;
    vi.mocked(api.createThread).mockImplementation(() => new Promise((resolve) => {
      resolveCreate = resolve;
    }));

    render(
      <ConsoleStoreProvider>
        <WebRuntimeProvider>
          <App />
        </WebRuntimeProvider>
      </ConsoleStoreProvider>,
    );
    await expectEntrance(mobile);
    await enterConversation("Alpha thread", mobile);
    expect(await screen.findByText("Alpha transcript")).toBeVisible();
    await waitForLiveConsole();

    const surface = await dashboard(mobile);
    await userEvent.click(within(surface).getByRole("button", { name: "New conversation" }));
    // Starting a conversation IS navigating, so on a phone it is pushed.
    if (mobile) await waitFor(() => expect(chatRegion()).not.toHaveAttribute("inert"));

    expect(await screen.findByRole("button", { name: "Creating conversation…" })).toBeDisabled();
    expect(screen.getByRole("status", { name: "Creating conversation" })).toBeVisible();
    expect(screen.queryByText("Start a new conversation")).toBeNull();
    expect(api.createThread).toHaveBeenCalledTimes(1);

    await act(async () => resolveCreate(thread("created-thread", "alpha")));
    expect(await screen.findByRole("heading", { name: "What should we work on?" })).toBeVisible();
    await waitFor(() => expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width));
  });

  it.each([
    { width: 1_280, height: 800, label: "desktop" },
    { width: 390, height: 844, label: "mobile" },
  ])("never paints new-conversation copy while an uncached persisted selection restores at $label size", async ({ width, height, label }) => {
    await page.viewport(width, height);
    const mobile = label === "mobile";
    await saveHydratedShell([alphaThread]);
    let resolveBootstrap!: () => void;
    let resolveThread!: () => void;
    vi.mocked(api.bootstrap).mockImplementation(() => new Promise((resolve) => {
      resolveBootstrap = () => resolve(bootstrap(
        [agent("alpha", { label: "Alpha" }), agent("beta", { label: "Beta" })],
        [alphaThread],
        alphaThread.id,
        { threadsSourceId: "alpha" },
      ));
    }));
    vi.mocked(api.thread).mockImplementation(() => new Promise((resolve) => {
      resolveThread = () => resolve(detail(alphaThread, "Alpha restored transcript"));
    }));

    render(
      <ConsoleStoreProvider>
        <WebRuntimeProvider>
          <App />
        </WebRuntimeProvider>
      </ConsoleStoreProvider>,
    );
    await expectEntrance(mobile);
    await enterConversation("Alpha thread", mobile);

    expect(await screen.findByRole("button", { name: "Loading conversation…" })).toBeDisabled();
    expect(screen.queryByText("Start a new conversation")).toBeNull();
    // Both reads are still held open, so waiting for the request cannot let the
    // state under test settle -- it only stops racing the store's first tick.
    await waitFor(() =>
      expect(api.thread).toHaveBeenCalledWith(alphaThread.id, expect.any(AbortSignal)));

    await act(async () => {
      resolveBootstrap();
      resolveThread();
    });
    expect(await screen.findByText("Alpha restored transcript")).toBeVisible();
    await waitFor(() => expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width));
  });

  it.each([
    { width: 1_280, height: 800, label: "desktop" },
    { width: 390, height: 844, label: "mobile" },
  ])("keeps a deferred cron route loading without opening the persisted fallback at $label size", async ({ width, height, label }) => {
    await page.viewport(width, height);
    const mobile = label === "mobile";
    const cronAgent = agent("alpha", {
      label: "Alpha",
      cron: { read: true, actions: false },
    });
    await saveHydratedShell([alphaThread], [cronAgent, agent("beta", { label: "Beta" })]);
    window.history.replaceState(null, "", cronChannelPath("alpha", "daily:report"));
    let resolveBootstrap!: () => void;
    let resolveOverview!: (value: CronOverview) => void;
    vi.mocked(api.bootstrap).mockImplementation(() => new Promise((resolve) => {
      resolveBootstrap = () => resolve(bootstrap(
        [cronAgent, agent("beta", { label: "Beta" })],
        [alphaThread],
        alphaThread.id,
        { threadsSourceId: "alpha" },
      ));
    }));
    vi.mocked(api.cronOverview).mockImplementation(() => new Promise((resolve) => {
      resolveOverview = resolve;
    }));
    vi.mocked(api.thread).mockImplementation(async (threadId) => threadId === cronThread.id
      ? detail(cronThread, "Cron restored transcript")
      : detail(alphaThread, "Wrong fallback transcript"));

    render(
      <ConsoleStoreProvider>
        <WebRuntimeProvider>
          <App />
        </WebRuntimeProvider>
      </ConsoleStoreProvider>,
    );
    // A cron channel has an address, so a phone lands on the conversation.
    if (mobile) await waitFor(() => expect(chatRegion()).not.toHaveAttribute("inert"));

    expect(await screen.findByRole("button", { name: "Loading conversation…" })).toBeDisabled();
    expect(screen.queryByText("Start a new conversation")).toBeNull();
    expect(api.thread).not.toHaveBeenCalled();
    const overview: CronOverview = {
      generatedAt: "2026-09-08T08:00:00.000Z",
      actionsEnabled: false,
      jobs: [{
        jobId: "daily:report",
        expression: "0 8 * * *",
        timezone: "Europe/Amsterdam",
        conversationId: "cron:daily:report",
        configured: true,
        declaredEnabled: true,
        effectiveEnabled: true,
        health: "healthy",
        threadId: cronThread.id,
      }],
    };
    if (mobile) {
      // Exercise the opposite race too: a hydrated cron-capable agent can
      // answer its overview before the live bootstrap. The bootstrap must
      // recognize the already-resolved route instead of re-arming it.
      await act(async () => resolveOverview(overview));
      expect(await screen.findByText("Cron restored transcript")).toBeVisible();
      await act(async () => resolveBootstrap());
    } else {
      await act(async () => resolveBootstrap());
      expect(api.thread).not.toHaveBeenCalled();
      expect(screen.queryByText("Wrong fallback transcript")).toBeNull();
      await act(async () => resolveOverview(overview));
    }
    expect(await screen.findByText("Cron restored transcript")).toBeVisible();
    expect(vi.mocked(api.thread).mock.calls.map((call) => call[0])).toEqual([cronThread.id]);
    expect(screen.queryByText("Start a new conversation")).toBeNull();
    await waitFor(() => expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width));
  });

  it.each([
    { width: 1_280, height: 800, label: "desktop" },
    { width: 390, height: 844, label: "mobile" },
  ])("switches the list to Automations without refetching at $label size", async ({ width, height, label }) => {
    await page.viewport(width, height);
    const mobile = label === "mobile";
    const cronAgent = agent("alpha", {
      label: "Alpha",
      cron: { read: true, actions: false },
    });
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
      [cronAgent, agent("beta", { label: "Beta" })],
      [alphaThread],
      alphaThread.id,
      { threadsSourceId: "alpha" },
    ));
    vi.mocked(api.cronOverview).mockResolvedValue({
      generatedAt: "2026-09-08T08:00:00.000Z",
      actionsEnabled: false,
      jobs: [{
        jobId: "daily:report",
        expression: "0 8 * * *",
        timezone: "Europe/Amsterdam",
        conversationId: "cron:daily:report",
        configured: true,
        declaredEnabled: true,
        effectiveEnabled: true,
        health: "healthy",
        threadId: cronThread.id,
      }],
    });

    render(
      <StrictMode>
        <ConsoleStoreProvider>
          <WebRuntimeProvider>
            <App />
          </WebRuntimeProvider>
        </ConsoleStoreProvider>
      </StrictMode>,
    );
    await expectTranscript("Alpha transcript", mobile);
    await waitForLiveConsole();
    await waitFor(() => expect(api.cronOverview).toHaveBeenCalledTimes(1));

    const scope = await dashboard(mobile);
    expect(within(scope).getByRole("heading", { name: "Recent" })).toBeVisible();
    await userEvent.click(within(scope).getByRole("button", { name: "Automations, 1 job" }));

    expect(within(scope).getByRole("heading", { name: "Automations" })).toBeVisible();
    const search = within(scope).getByRole("searchbox", { name: "Search automations" });
    await userEvent.type(search, "daily");
    expect(within(scope).getByRole("button", { name: "Open run history for daily:report" })).toBeVisible();
    expect(api.cronOverview).toHaveBeenCalledTimes(1);
    await userEvent.click(within(scope).getByRole("button", { name: "Chats" }));
    expect(within(scope).getByRole("searchbox", { name: "Search conversations" })).toHaveValue("");
    expect(within(scope).getByRole("heading", { name: "Recent" })).toBeVisible();
    await waitFor(() => expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width));
  });

  it.each([
    { width: 1_280, height: 800, label: "desktop" },
    { width: 390, height: 844, label: "mobile" },
  ])("keeps a synthetic delayed B to A to B switch owned at $label size", async ({ width, height, label }) => {
    await page.viewport(width, height);
    const mobile = label === "mobile";
    let resolveBeta!: (answer: { readonly threads: readonly ThreadSummary[] }) => void;
    vi.mocked(api.threads).mockImplementation(() => new Promise((resolve) => {
      resolveBeta = resolve;
    }));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    render(
      <StrictMode>
        <ConsoleStoreProvider>
          <WebRuntimeProvider>
            <App />
          </WebRuntimeProvider>
        </ConsoleStoreProvider>
      </StrictMode>,
    );

    await expectTranscript("Alpha transcript", mobile);
    await waitForLiveConsole();
    await chooseAgent("Beta", mobile);
    expect(await loadingControl()).toBeDisabled();
    expect(screen.queryByText("Start a new conversation")).toBeNull();
    expect(screen.queryByText("Something went wrong")).toBeNull();
    await expectNewConversationDisabled(mobile);
    await waitFor(() => expect(api.threads).toHaveBeenCalledTimes(1));

    await chooseAgent("Alpha", mobile);
    await expectTranscript("Alpha transcript", mobile);
    await chooseAgent("Beta", mobile);
    expect(await loadingControl()).toBeDisabled();
    expect(api.threads).toHaveBeenCalledTimes(1);

    await act(async () => { resolveBeta({ threads: [betaThread] }); });
    await expectTranscript("Beta transcript", mobile);
    expect(screen.queryByText("Alpha transcript")).toBeNull();
    expect(screen.queryByText("Something went wrong")).toBeNull();
    expect(api.threads).toHaveBeenCalledTimes(1);
    expect(consoleError.mock.calls.flat().some((value) =>
      String(value).includes("render failed") || String(value).includes("useClientLookup"),
    )).toBe(false);
    await waitFor(() => expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width));
    consoleError.mockRestore();
  });

  it.each([
    { width: 1_280, height: 800, label: "desktop" },
    { width: 390, height: 844, label: "mobile" },
  ])("keeps an uncached archive replacement failure explicit and retryable at $label size", async ({ width, height, label }) => {
    await page.viewport(width, height);
    const mobile = label === "mobile";
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
      [agent("alpha", { label: "Alpha" }), agent("beta", { label: "Beta" })],
      [alphaThread, olderAlphaThread],
      alphaThread.id,
      { threadsSourceId: "alpha" },
    ));
    vi.mocked(api.patchThread).mockResolvedValue({
      ...alphaThread,
      archivedAt: "2026-09-08T09:00:00.000Z",
    });
    let replacementReads = 0;
    vi.mocked(api.thread).mockImplementation(async (threadId) => {
      if (threadId === olderAlphaThread.id) {
        replacementReads += 1;
        if (replacementReads === 1) throw new Error("Archive replacement unavailable");
        return detail(olderAlphaThread, "Older Alpha transcript");
      }
      return detail(alphaThread, "Alpha transcript");
    });

    render(
      <StrictMode>
        <ConsoleStoreProvider>
          <WebRuntimeProvider>
            <App />
          </WebRuntimeProvider>
        </ConsoleStoreProvider>
      </StrictMode>,
    );

    await enterConversation("Alpha thread", mobile);
    expect(await screen.findByText("Alpha transcript")).toBeVisible();
    await waitForLiveConsole();
    // Filing a conversation happens from the conversation itself: the rows in
    // the dashboard are for going somewhere, and carry no archive control.
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    await userEvent.click(screen.getByRole("button", { name: "Conversation actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Archive conversation" }));
    confirmSpy.mockRestore();

    const failure = await conversationFailure();
    expect(failure).toHaveTextContent("Archive replacement unavailable");
    expect(screen.queryByText("Start a new conversation")).toBeNull();
    expect(screen.queryByText("Start a conversation")).toBeNull();
    await expectNewConversationDisabled(mobile);

    const retry = screen.getByText("Retry conversation", { selector: "button" });
    retry.scrollIntoView({ block: "center" });
    await userEvent.click(retry);
    expect(await screen.findByText("Older Alpha transcript")).toBeVisible();
    expect(document.querySelector(".chat-empty[role='alert']")).toBeNull();
    expect(replacementReads).toBe(2);
    await waitFor(() => expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width));
  });

  it.each([
    { width: 1_280, height: 800, label: "desktop" },
    { width: 390, height: 844, label: "mobile" },
  ])("keeps a cold bucket transcript failure explicit and retryable at $label size", async ({ width, height, label }) => {
    await page.viewport(width, height);
    const mobile = label === "mobile";
    vi.mocked(api.threads).mockResolvedValue({ threads: [betaThread] });
    let betaReads = 0;
    vi.mocked(api.thread).mockImplementation(async (threadId) => {
      if (threadId !== betaThread.id) return detail(alphaThread, "Alpha transcript");
      betaReads += 1;
      if (betaReads === 1) throw new Error("Beta transcript unavailable");
      return detail(betaThread, "Beta transcript");
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    render(
      <StrictMode>
        <ConsoleStoreProvider>
          <WebRuntimeProvider>
            <App />
          </WebRuntimeProvider>
        </ConsoleStoreProvider>
      </StrictMode>,
    );

    await expectTranscript("Alpha transcript", mobile);
    await waitForLiveConsole();
    await chooseAgent("Beta", mobile);
    await waitFor(() => expect(api.threads).toHaveBeenCalledTimes(1));

    const failure = await conversationFailure();
    expect(failure).toHaveTextContent("Beta transcript unavailable");
    expect(screen.queryByText("Start a new conversation")).toBeNull();
    expect(screen.queryByText("Start a conversation")).toBeNull();
    expect(screen.queryByRole("status", { name: "Loading conversation" })).toBeNull();
    await expectNewConversationDisabled(mobile);
    expect(api.threads).toHaveBeenCalledTimes(1);
    expect(betaReads).toBe(1);

    // The failure and its retry live on the conversation; a phone reaches
    // them through the row the listing did deliver.
    await enterConversation("Beta thread", mobile);
    const retry = screen.getByText("Retry conversation", { selector: "button" });
    retry.scrollIntoView({ block: "center" });
    await userEvent.click(retry);
    await waitFor(() => expect(betaReads).toBe(2));
    expect(api.threads).toHaveBeenCalledTimes(1);
    await expectTranscript("Beta transcript", mobile);
    expect(document.querySelector(".chat-empty[role='alert']")).toBeNull();
    expect(screen.queryByText("Alpha transcript")).toBeNull();
    expect(consoleError.mock.calls.flat().some((value) =>
      String(value).includes("render failed") || String(value).includes("useClientLookup"),
    )).toBe(false);
    await waitFor(() => expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width));
    consoleError.mockRestore();
  });
});

describe("restart proposals in cached conversations", () => {
  it.each([
    { width: 1_280, height: 800, label: "desktop" },
    { width: 390, height: 844, label: "mobile" },
  ])("restores a used and a superseded proposal at $label size", async ({ width, height, label }) => {
    await page.viewport(width, height);
    const mobile = label === "mobile";
    const summary = { ...alphaThread, messageCount: 2 };
    const settled: RestartOperation = {
      id: "fixture-restart", sourceId: "alpha", stage: "back_online", outcome: "success",
      requestedAt: "2026-09-08T08:01:00Z", deadline: "2026-09-08T08:03:00Z",
    };
    const make = (id: string, text: string, restartable: RestartProposalPart["restartable"]): WebMessage => {
      const message = detail(summary, text).messages[0]!;
      return { ...message, id, parts: [...message.parts, { type: "restart_proposal", id, restartable }] };
    };
    let restarted = false;
    const proposals = () => [
      make("apply-change", "Apply a local configuration change.", restarted
        ? { state: "used", operationId: settled.id } : { state: "available" }),
      make("alternate-suggestion", "An earlier restart suggestion.", restarted
        ? { state: "stale", reason: "The agent has restarted since this suggestion." } : { state: "available" }),
    ];
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
      [agent("alpha", { label: "Alpha" })], [summary, olderAlphaThread], summary.id,
      { threadsSourceId: "alpha" },
    ));
    vi.mocked(api.thread).mockImplementation(async (id) => id === summary.id
      ? { thread: summary, messages: proposals() } : detail(olderAlphaThread, "Other conversation"));
    let warmReadGate: Promise<void> | undefined;
    vi.mocked(api.message).mockImplementation(async (_threadId, id) => {
      await warmReadGate;
      return proposals().find((item) => item.id === id)!;
    });
    vi.mocked(api.restartFromProposal).mockImplementation(async () => {
      restarted = true;
      return settled;
    });
    vi.mocked(api.restartStatus).mockResolvedValue(settled);
    const openConsole = () => render(<ConsoleStoreProvider><WebRuntimeProvider><App /></WebRuntimeProvider></ConsoleStoreProvider>);
    const openThread = async (title: string) => {
      const surface = await dashboard(mobile);
      await userEvent.click(within(surface).getByRole("button", { name: `Open ${title}` }));
    };
    const assertSettled = async () => {
      expect(await screen.findByText("Restarted — agent is back online.")).toBeVisible();
      expect(await screen.findByText("The agent has restarted since this suggestion.")).toBeVisible();
      for (const card of screen.getAllByRole("region", { name: "Agent restart" })) {
        expect(within(card).queryByRole("button")).toBeNull();
      }
    };

    const first = openConsole();
    await enterConversation(summary.title, mobile);
    const actions = await screen.findAllByRole("button", { name: "Restart Alpha" });
    await userEvent.click(actions[0]!);
    await userEvent.click(await screen.findByRole("button", { name: "Confirm restart" }));
    expect(await screen.findByText("Restarted — agent is back online.")).toBeVisible();
    expect(api.restartFromProposal).toHaveBeenCalledExactlyOnceWith(summary.id, "apply-change", "apply-change");
    await openThread(olderAlphaThread.title);
    expect(await screen.findByText("Other conversation")).toBeVisible();
    const priorThreadReads = vi.mocked(api.thread).mock.calls.length;
    let releaseWarmReads!: () => void;
    warmReadGate = new Promise((resolve) => { releaseWarmReads = resolve; });
    await openThread(summary.title);
    // The full transcript is held with its original availability and is not
    // reread just because the user switches conversations.
    expect(await screen.findByText("Apply a local configuration change.")).toBeVisible();
    expect(screen.queryAllByRole("button", { name: "Restart Alpha" })).toHaveLength(0);
    expect(screen.getAllByText("Checking restart status…")).toHaveLength(2);
    await act(async () => releaseWarmReads());
    await assertSettled();
    expect(api.thread).toHaveBeenCalledTimes(priorThreadReads);
    const shots = import.meta.env.VITE_RESTART_PROPOSAL_SHOTS;
    if (shots) await page.screenshot({ path: `${shots}/restart-proposals-synthetic-${label}.png` });

    first.unmount();
    await persistence.clearAll();
    window.history.replaceState(null, "", "/");
    openConsole();
    await expectEntrance(mobile);
    await enterConversation(summary.title, mobile);
    await assertSettled();
    expect(api.restartFromProposal).toHaveBeenCalledTimes(1);
  });
});

describe("restart progress in a conversation", () => {
  it.each([
    { width: 1_280, height: 800, label: "desktop" },
    { width: 390, height: 844, label: "phone" },
  ])("shows an in-flight proposal restart in the shared progress panel at $label size", async ({ width, height, label }) => {
    await page.viewport(width, height);
    const mobile = label === "phone";
    const inFlight: RestartOperation = {
      id: "fixture-restart", sourceId: "alpha", stage: "restarting",
      requestedAt: "2026-09-08T08:01:00Z", deadline: "2026-09-08T08:03:00Z",
    };
    const answer = detail(alphaThread, "I updated the local configuration. Restart to load it.").messages[0]!;
    const message: WebMessage = { ...answer, parts: [...answer.parts, { type: "restart_proposal", id: "apply-change",
      reason: "Load the updated configuration.", restartable: { state: "used", operationId: inFlight.id } }] };
    vi.mocked(api.thread).mockResolvedValue({ thread: alphaThread, messages: [message] });
    vi.mocked(api.restartStatus).mockResolvedValue(inFlight);
    render(<ConsoleStoreProvider><WebRuntimeProvider><App /></WebRuntimeProvider></ConsoleStoreProvider>);
    await enterConversation(alphaThread.title, mobile);
    const title = await screen.findByRole("heading", { name: "Restarting Alpha", level: 3 });
    const panel = title.closest<HTMLElement>("section")!;
    expect(panel).toHaveClass("host-update-progress", "lifecycle-progress", "restart-agent-progress");
    expect(panel.closest(".activity-root")).toBeNull();
    expect(screen.getAllByRole("list", { name: "Restart progress" })).toHaveLength(1);
    expect(within(panel).getByRole("list", { name: "Restart progress" }).querySelector('[aria-current="step"]'))
      .toHaveTextContent("Reconnect, in progress");
    // The chat card brings the panel's styles; Settings has never opened.
    expect(document.querySelector(".settings-workspace")).toBeNull();
    const segment = panel.querySelector<HTMLElement>(".host-update-bar-segment")!;
    expect(getComputedStyle(segment).height).toBe("7px");
    expect(getComputedStyle(panel).borderTopLeftRadius).toBe("12px");
    expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    const shots = import.meta.env.VITE_RESTART_PROGRESS_SHOTS as string | undefined;
    if (shots) await page.screenshot({ path: `${shots}/chat-restart-in-progress-${label}-${width}x${height}.png` });
  });
});

// Use persisted stale transcripts and hold the read open: every intermediate
// commit goes through the real assistant-ui providers, messages and parts.
describe("changing cached transcript shapes", () => {
  it.each(["shrink", "grow", "settle"] as const)("survives %s and rapid cached switches", async (shape) => {
    await page.viewport(1280, 800);
    const other = { ...olderAlphaThread };
    const make = (summary: ThreadSummary, count: number): ThreadDetail => ({
      thread: { ...summary, messageCount: count },
      messages: Array.from({ length: count }, (_, index) => ({
        ...detail(summary, `${summary.id} body ${index}`).messages[0]!,
        id: `${summary.id}-${index}`,
      })),
    });
    const rich = make(alphaThread, 4);
    const running: WebMessage = {
      ...rich.messages[3]!, status: "running",
      parts: [
        { type: "text", text: " " },
        { type: "reasoning", text: "Inspecting the fixture" },
        { type: "tool-call", toolCallId: "fixture-tool", toolName: "Read", status: "running", args: {} },
        { type: "text", text: "Streaming fixture" },
      ],
    };
    const cached = shape === "grow" ? make(alphaThread, 1) : { ...rich, messages: [...rich.messages.slice(0, 3), running] };
    const refreshed = shape === "shrink" ? make(alphaThread, 1)
      : shape === "grow" ? rich
      : { ...rich, messages: [...rich.messages.slice(0, 3), {
          ...running, seq: 1, status: "complete" as const,
          parts: [
            { type: "reasoning" as const, text: "." },
            { type: "text" as const, text: "Settled fixture" },
            { type: "tool-call" as const, toolCallId: "fixture-tool", toolName: "Read", status: "complete" as const, result: "done" },
          ],
        }] };
    const empty = make(other, 0);
    await saveHydratedShell([cached.thread, empty.thread]);
    await persistence.save({ entries: [cached, empty].map((value) => ({
      ...value, stale: true, syncedAt: Date.now(),
      repairedToolCallIds: new Set<string>(), pagedInIds: new Set<string>(),
    })) });
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
      [agent("alpha", { label: "Alpha" })], [cached.thread, empty.thread], alphaThread.id,
      { threadsSourceId: "alpha" },
    ));
    let resolveRefresh!: (value: ThreadDetail) => void;
    vi.mocked(api.thread).mockImplementation((id) => id === alphaThread.id
      ? new Promise((resolve) => { resolveRefresh = resolve; }) : Promise.resolve(empty));
    const commits: { selected: string | null; runtime: string | null; count: number; viewport: Element | null }[] = [];
    function ObserveCommits() {
      const { selectedThreadId } = useConsoleStore();
      const runtime = useAuiState((state) =>
        (state.thread.extras as { selectedThreadId: string | null }).selectedThreadId);
      const count = useAuiState((state) => state.thread.messages.length);
      useLayoutEffect(() => {
        commits.push({ selected: selectedThreadId, runtime, count, viewport: document.querySelector(".thread-viewport") });
      });
      return null;
    }
    render(<StrictMode><ConsoleStoreProvider><WebRuntimeProvider><App /><ObserveCommits /></WebRuntimeProvider></ConsoleStoreProvider></StrictMode>);
    await screen.findByText("alpha-thread body 0");
    await waitFor(() => expect(resolveRefresh).toBeTypeOf("function"));
    expect(renderReports).not.toHaveBeenCalled();
    const panel = document.querySelector(".chat-panel");
    // Separate browser events, not one React batch: each selection commits.
    for (let index = 0; index < 4; index += 1) {
      await userEvent.click(screen.getByRole("button", { name: "Open Older Alpha thread" }));
      await waitFor(() => expect(screen.queryByText("alpha-thread body 0")).toBeNull());
      expect(renderReports).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole("button", { name: "Open Alpha thread" }));
      await screen.findByText("alpha-thread body 0");
      expect(document.querySelector(".chat-panel")).toBe(panel);
      expect(renderReports).not.toHaveBeenCalled();
    }
    await act(async () => resolveRefresh({ ...refreshed, thread: { ...refreshed.thread, revision: (cached.thread.revision ?? 0) + 1 } }));
    if (shape === "settle") await screen.findByText("Settled fixture");
    else if (shape === "grow") await screen.findByText("alpha-thread body 3");
    else await waitFor(() => expect(screen.queryByText("Streaming fixture")).toBeNull());
    expect(renderReports).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Open Older Alpha thread" }));
    await waitFor(() => expect(screen.queryByText("alpha-thread body 0")).toBeNull());
    expect(renderReports).not.toHaveBeenCalled();
    const lagging = commits.find((commit) => commit.selected === other.id && commit.runtime === alphaThread.id);
    expect(lagging).toBeDefined();
    expect(lagging?.count).toBe(cached.messages.length);
    const before = commits.find((commit) => commit.selected === alphaThread.id && commit.count === cached.messages.length);
    // Selection does not blank or remount the old transcript. The viewport
    // changes only with the runtime snapshot which supplies its index lookups.
    expect(lagging?.viewport).toBe(before?.viewport);
    const settled = commits.find((commit) => commit.runtime === other.id);
    expect(settled?.count).toBe(0);
    expect(settled?.viewport).not.toBe(lagging?.viewport);
  });
});

describe("store updates while the runtime replaces a transcript", () => {
  const filled = (summary: ThreadSummary, count: number): ThreadDetail => ({
    thread: { ...summary, messageCount: count },
    messages: Array.from({ length: count }, (_, index) => ({
      ...detail(summary, `${summary.id} body ${index}`).messages[0]!, id: `${summary.id}-${index}`,
    })),
  });
  const rows = () => document.querySelectorAll(".message-assistant").length;

  /**
   * assistant-ui replaces its message list before it notifies the rows. Commit
   * store updates synchronously through that gap, as a tap or a stream event
   * can, whenever the store selects or publishes another transcript.
   */
  let armed = false;
  /** Store updates started while the runtime had changed and the rows had not been told. */
  let gaps = 0;
  let misplaced: string[] = [];
  function UpdateThroughGap() {
    const store = useConsoleStore();
    const aui = useAui();
    const messages = store.detail?.messages;
    const { selectedThreadId } = store;
    const held = useRef({ messages, selectedThreadId });
    useEffect(() => {
      const replaced = held.current.messages !== messages || held.current.selectedThreadId !== selectedThreadId;
      held.current = { messages, selectedThreadId };
      if (!armed || !replaced) return;
      let told = aui.thread().getState().messages;
      const stop = aui.subscribe(() => { told = aui.thread().getState().messages; });
      queueMicrotask(() => {
        for (const destination of ["automations", "chats", "automations", "chats"] as const) {
          const { extras, messages: live } = aui.thread().getState();
          const owner = (extras as { selectedThreadId: string }).selectedThreadId;
          if (live[0] && !live[0].id.startsWith(owner)) misplaced.push(`${owner} holds ${live[0].id}`);
          if (live !== told) gaps += 1;
          flushSync(() => store.setNavigationDestination(destination));
        }
        stop();
      });
    }, [aui, messages, selectedThreadId, store]);
    return null;
  }
  const open = () => render(
    <ConsoleStoreProvider><WebRuntimeProvider><App /><UpdateThroughGap /></WebRuntimeProvider></ConsoleStoreProvider>,
  );

  beforeEach(async () => {
    gaps = 0;
    armed = false;
    misplaced = [];
    await page.viewport(1280, 800);
    vi.mocked(api.cronOverview).mockResolvedValue({ generatedAt: "2026-09-08T08:00:00.000Z", actionsEnabled: false, jobs: [] });
  });

  it("keeps the previous transcript out of a conversation a bootstrap selects", async () => {
    const cached = filled(alphaThread, 4);
    await saveHydratedShell([cached.thread]);
    await persistence.save({ entries: [{
      ...cached, stale: true, syncedAt: Date.now(),
      repairedToolCallIds: new Set<string>(), pagedInIds: new Set<string>(),
    }] });
    let answer!: () => void;
    vi.mocked(api.bootstrap).mockImplementation(() => new Promise((resolve) => {
      answer = () => resolve(bootstrap([agent("beta", { label: "Beta" })], [betaThread], betaThread.id, { threadsSourceId: "beta" }));
    }));
    let load!: () => void;
    vi.mocked(api.thread).mockImplementation((id) => new Promise((resolve) => {
      if (id === betaThread.id) load = () => resolve(filled(betaThread, 2));
    }));
    open();
    await screen.findByText("alpha-thread body 3");
    await waitFor(() => expect(answer).toBeTypeOf("function"));
    armed = true;
    answer();
    await waitFor(() => expect(load).toBeTypeOf("function"));
    await waitFor(() => expect(gaps).toBeGreaterThan(0));
    await waitFor(() => expect(rows()).toBe(0));
    expect(renderReports).not.toHaveBeenCalled();
    load();
    await screen.findByText("beta-thread body 1");
    expect(misplaced).toEqual([]);
  });

  it("drops the rows of a selected cron transcript before they read it", async () => {
    const cron = { ...cronThread, revision: 1 };
    localStorage.setItem(SELECTED_THREADS_STORAGE_KEY, JSON.stringify({ alpha: cron.id }));
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
      [agent("alpha", { label: "Alpha" })], [cron], cron.id, { threadsSourceId: "alpha" },
    ));
    vi.mocked(api.thread).mockResolvedValue(filled(cron, 4));
    open();
    await screen.findByText("cron-thread body 3");
    await waitForLiveConsole();
    const revised = { ...cron, revision: 2 };
    vi.mocked(api.thread).mockResolvedValue(filled(revised, 1));
    armed = true;
    act(() => SyntheticEventSource.latest!.onmessage!(new MessageEvent("message", { data: JSON.stringify({
      id: "cron-revised", version: 1, type: "thread.changed", at: "2026-09-08T08:01:00.000Z", threadId: cron.id, payload: { thread: revised },
    }) })));
    await waitFor(() => expect(gaps).toBeGreaterThan(0));
    expect(renderReports).not.toHaveBeenCalled();
    await waitFor(() => expect(rows()).toBe(1));
  });

  it("loads earlier messages above one with an attachment", async () => {
    const page1 = filled(alphaThread, 2);
    const attached: WebMessage = { ...page1.messages[0]!, role: "user", attachments: [{
      id: "garden-notes", name: "garden-notes.txt", contentType: "text/plain", sizeBytes: 12,
    }] as unknown as WebMessage["attachments"] };
    vi.mocked(api.thread).mockResolvedValue({ ...page1, messages: [attached, page1.messages[1]!], messagesNextCursor: "earlier" });
    vi.mocked(api.messages).mockResolvedValue({ messages: [{
      ...attached, id: "alpha-thread-earlier", attachments: [], parts: [{ type: "text", text: "alpha-thread earlier" }],
      createdAt: "2026-09-08T07:00:00.000Z", updatedAt: "2026-09-08T07:00:00.000Z",
    }] });
    open();
    await screen.findAllByText("garden-notes.txt");
    await waitForLiveConsole();
    armed = true;
    await userEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
    await screen.findByText("alpha-thread earlier");
    expect(gaps).toBeGreaterThan(0);
    expect(renderReports).not.toHaveBeenCalled();
    expect(screen.getAllByText("garden-notes.txt").length).toBeGreaterThan(0);
  });
});
