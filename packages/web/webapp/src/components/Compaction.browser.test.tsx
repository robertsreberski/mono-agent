import { AssistantRuntimeProvider, ThreadPrimitive, useExternalStoreRuntime } from "@assistant-ui/react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { useCallback, useState } from "react";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import { compactionMarkerIdsForMessages, convertWebMessage, visibleCompactionMessages } from "../runtime";
import { compactionPreviewMarkersForMessages, type AgentCompactionProgress } from "../compaction-presentation";
import { CompactionPreviewScope } from "./CompactionPreview";
import type { WebMessage } from "../types";
import { AssistantMessage, CompactionMarkerRow, SystemMessage, UserMessage } from "./Messages";
import { ModelMarkers } from "./ModelMarkers";
import { autoMidTurnMessage } from "../test/auto-midturn";
import { ContextDisplay } from "./assistant-ui/ContextDisplay";
import { CompactionMotionScope } from "./compaction-motion";
import { ManualCompactionMarker } from "./ManualCompactionMarker";
import { thread } from "../test/fixtures";
import "../styles.css";

declare module "@vitest/browser/context" {
  interface BrowserCommands {
    emulateReducedMotion(reducedMotion: "reduce" | "no-preference" | null): Promise<void>;
    emulateColorScheme(colorScheme: "light" | "dark" | null): Promise<void>;
  }
}

const apiMock = vi.hoisted(() => ({ compactThread: vi.fn(), threadUsage: vi.fn(), compactionPreview: vi.fn() }));
vi.mock("../api", async (original) => ({ ...(await original<typeof import("../api")>()), api: apiMock }));
const answer: WebMessage = {
  id: "answer", threadId: "thread", role: "assistant", status: "complete", attachments: [],
  createdAt: "2026-01-15T10:00:00Z", updatedAt: "2026-01-15T10:00:01Z",
  parts: [{ type: "text", text: "The fictional garden plan is ready." }],
};
function CompactConversation({ slow = false, onRelease, initialMessage = answer, showContext = true }: {
  readonly slow?: boolean; readonly onRelease?: (release: () => void) => void;
  readonly initialMessage?: WebMessage; readonly showContext?: boolean;
}) {
  const [message, setMessage] = useState(initialMessage);
  const [compacting, setCompacting] = useState(false);
  const activeThread = thread("thread", "alpha", compacting ? { compaction: {
    status: "running", trigger: "manual", startedAt: "2026-01-15T10:00:00Z",
  } } : {});
  const convertMessage = useCallback((value: WebMessage) => convertWebMessage(value), []);
  const runtime = useExternalStoreRuntime<WebMessage>({
    messages: [message], convertMessage, onNew: async () => undefined,
    adapters: { threadList: {
      threadId: "thread", isLoading: false,
      threads: [{ id: "thread", remoteId: "thread", status: "regular" }], archivedThreads: [],
      onSwitchToNewThread: async () => undefined, onSwitchToThread: () => undefined,
      onRename: async () => undefined, onArchive: async () => undefined, onUnarchive: async () => undefined,
    } },
  });
  apiMock.compactThread.mockImplementation(async () => {
    if (slow) {
      setCompacting(true);
      await new Promise<void>((resolve) => onRelease?.(resolve));
    }
    const result = { status: "succeeded", trigger: "manual", operationId: "fictional-compact",
      timestamp: Date.parse("2026-01-15T10:00:02Z"),
      tokensBefore: 183_400, tokensAfter: 41_300, tokenCountsExact: false };
    // The store's message.changed projection replaces the settled message after Compact.
    setMessage((current) => ({ ...current, updatedAt: "2026-01-15T10:00:02Z", parts: [...current.parts, {
      type: "telemetry", event: "runtime_telemetry", data: { kind: "context_compaction", data: result },
    }] }));
    setCompacting(false);
    return result;
  });
  return <AssistantRuntimeProvider runtime={runtime}>
    <ThreadPrimitive.Root className="thread-root"><ThreadPrimitive.Viewport className="thread-viewport">
      <div className="message-column"><ThreadPrimitive.Messages components={{ AssistantMessage, UserMessage }} />
        <ManualCompactionMarker thread={activeThread} detail={{ thread: activeThread, messages: [message] }} />
      </div>
    </ThreadPrimitive.Viewport></ThreadPrimitive.Root>
    {showContext && <div style={{ position: "fixed", bottom: 70, right: 16 }}><ContextDisplay
      context={{ status: "current", usage: { total: 183_400, contextWindow: 200_000 } }}
      totals={{ total: {}, byModel: [], computedAt: "2026-01-15T10:00:00Z" }} compactThreadId="thread" manualCompacting={compacting}
    /></div>}
  </AssistantRuntimeProvider>;
}
afterEach(async () => { vi.clearAllMocks(); await commands.emulateReducedMotion(null); await commands.emulateColorScheme(null); await page.viewport(1440, 1000); });
describe("Transcript compaction", () => {
  it.each([[1440, 1000, "desktop"], [390, 844, "phone"]])("keeps a running manual operation visible after closing the dialog at %ipx", async (width, height, label) => {
    await page.viewport(width, height);
    let release!: () => void;
    render(<CompactConversation slow onRelease={(finish) => { release = finish; }} />);
    fireEvent.click(screen.getByRole("button", { name: /^Context usage:/u }));
    fireEvent.click(screen.getByRole("button", { name: "Compact" }));
    const row = await screen.findByRole("note", { name: "Compacting context… · manual" });
    expect(row).toBeVisible();
    await commands.emulateReducedMotion("reduce");
    expect(getComputedStyle(row.querySelector(".context-compaction-card")!).animationName).toBe("none");
    await commands.emulateReducedMotion(null);
    fireEvent.click(document.querySelector<HTMLElement>(".context-display-backdrop") ?? document.body);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Context usage" })).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: /Context usage:.*compacting/u })).toHaveAttribute("data-busy");
    const shots = import.meta.env.VITE_CONTEXT_FOLLOWUP_SHOTS as string | undefined;
    if (shots) await page.screenshot({ path: `${shots}/compaction-running-${label}.png` });
    release();
    expect(await screen.findByRole("note", { name: "Context compacted · ≈183.4k → ≈41.3k tokens · manual" })).toBeVisible();
    expect(screen.queryByRole("note", { name: "Compacting context… · manual" })).not.toBeInTheDocument();
  });
  it.each([[1440, 1000, "desktop"], [390, 844, "phone"]])("shows the persisted row after Compact at %ipx", async (width, height, label) => {
    await page.viewport(width, height);
    render(<CompactConversation />);
    expect(screen.queryByText(/Context compacted/u)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Context usage:/u }));
    fireEvent.click(screen.getByRole("button", { name: "Compact" }));
    const row = await screen.findByRole("note", { name: "Context compacted · ≈183.4k → ≈41.3k tokens · manual" });
    expect(row).toBeVisible();
    expect(screen.getByText("The fictional garden plan is ready.").compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(document.querySelector<HTMLElement>(".context-display-backdrop") ?? document.body);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Context usage" })).not.toBeInTheDocument());
    const shots = import.meta.env.VITE_CONTEXT_FOLLOWUP_SHOTS as string | undefined;
    if (shots) await page.screenshot({ path: `${shots}/compaction-row-${label}.png` });
  });
});

const shotDirectory = import.meta.env.VITE_COMPACTION_MARKER_SHOTS as string | undefined;
describe("Compaction marker and unknown context visual states", () => {
  afterEach(async () => { document.documentElement.removeAttribute("data-console-theme"); await commands.emulateColorScheme(null); });
  it.each(["light", "dark"] as const)("colors the pre-turn dash muted in every %s palette", async (scheme) => {
    await page.viewport(800, 360);
    await commands.emulateColorScheme(scheme);
    render(<div style={{ padding: 36, zoom: 4 }}><ContextDisplay context={{ status: "unavailable" }}
      totals={{ total: {}, byModel: [], settledAssistantTurns: 0, computedAt: "2026-01-15T10:00:00Z" }} /></div>);
    const trigger = screen.getByRole("button", { name: /Context usage:/u });
    const percent = trigger.querySelector<HTMLElement>(".context-display-trigger-percent")!;
    expect(percent.textContent).toBe("—");
    expect(trigger).toHaveAttribute("data-unknown");
    for (const palette of ["default", "ocean", "plum", "terracotta"]) {
      if (palette === "default") document.documentElement.removeAttribute("data-console-theme");
      else document.documentElement.setAttribute("data-console-theme", palette);
      const reference = document.createElement("span");
      reference.style.color = "var(--text-muted)";
      document.body.append(reference);
      expect(getComputedStyle(percent).color).toBe(getComputedStyle(reference).color);
      reference.remove();
    }
    document.documentElement.removeAttribute("data-console-theme");
    if (shotDirectory) await page.screenshot({ path: `${shotDirectory}/dash-${scheme}.png` });
  });
  it("mutes even a stale percent while context is loading", () => {
    render(<ContextDisplay contextLoading context={{ status: "current", usage: { total: 10_000, contextWindow: 20_000 } }}
      totals={{ total: {}, byModel: [], computedAt: "2026-01-15T10:00:00Z" }} />);
    const trigger = screen.getByRole("button", { name: /Context usage: loading/u });
    expect(trigger).toHaveAttribute("data-unknown");
    const percent = trigger.querySelector<HTMLElement>(".context-display-trigger-percent")!;
    expect(percent.textContent).not.toBe("—");
    const reference = document.createElement("span");
    reference.style.color = "var(--text-muted)";
    document.body.append(reference);
    expect(getComputedStyle(percent).color).toBe(getComputedStyle(reference).color);
    reference.remove();
  });
  it("shows the automatic divider between two readable Activity bands", async () => {
    await page.viewport(1440, 900);
    render(<CompactConversation initialMessage={autoMidTurnMessage} showContext={false} />);
    const activityButtons = await screen.findAllByRole("button", { name: "Activity" });
    expect(activityButtons).toHaveLength(2);
    const divider = screen.getByRole("note", { name: /Context compacted.*automatic/u });
    expect(divider.closest(".activity-root")).toBeNull();
    fireEvent.click(activityButtons[0]!);
    fireEvent.click(activityButtons[1]!);
    expect(screen.getByText("Read")).toBeVisible();
    expect(screen.getByText("Search")).toBeVisible();
    if (shotDirectory) await page.screenshot({ path: `${shotDirectory}/auto-midturn.png` });
  });
  it("shows compaction next to a model change in a transcript", async () => {
    await page.viewport(1440, 900);
    render(<div className="thread-root"><div className="thread-viewport"><div className="message-column">
      <ModelMarkers transitions={[{ type: "conversation-marker", kind: "model", at: "2026-01-15T09:00:00Z",
        before: { model: "atlas/standard", effort: "high" }, after: { model: "grove/fast", effort: "medium" } }]} />
      <div className="message message-assistant">A fictional garden plan is ready.</div>
      <CompactionMarkerRow marker={{ type: "conversation-marker", kind: "compaction", at: "2026-01-15T10:00:00Z",
        operationId: "fictional-compact", trigger: "manual", status: "succeeded", tokensBefore: 183_400, tokensAfter: 41_300 }} />
    </div></div></div>);
    expect(screen.getByRole("note", { name: /Context compacted/u })).toBeVisible();
    if (shotDirectory) await page.screenshot({ path: `${shotDirectory}/markers-desktop.png` });
  });
});


const progressShots = import.meta.env.VITE_COMPACTION_PROGRESS_SHOTS as string | undefined;
const touch = inject("providerUsageTouch");
const fixtureOperation = "abcdef01-2345-4678-89ab-cdef01234567";
const markerId = "fixture-retained-marker";
function StagedConversation({ manual, fact, succeeded = false, live = true, longHistory = false }: { manual: boolean; fact?: AgentCompactionProgress; succeeded?: boolean; live?: boolean; longHistory?: boolean }) {
  const active = thread("thread", "alpha", manual && !succeeded ? { compaction: {
    status: "running", trigger: "manual", startedAt: answer.createdAt, progress: fact,
  } } : {});
  const receipt = { operationId: fixtureOperation, trigger: manual ? "manual" : "proactive", status: succeeded ? "succeeded" : "running",
    progress: succeeded ? undefined : fact, tokensBefore: 110_000, tokensAfter: 28_000, tokenCountsExact: false };
  const message: WebMessage = { ...answer, status: !manual && !succeeded ? "running" : "complete", parts: [
    { type: "text", text: "The north bed will stay open for winter greens. The sheltered shelf has room for a small batch of seed trays." },
    ...(manual && !succeeded ? [] : [{ type: "telemetry" as const, event: "runtime_telemetry",
      data: { kind: "context_compaction", data: receipt } }]),
    ...(!manual && succeeded ? [{ type: "text" as const, text: "Next, check the watering route before ordering trays or moving the cart." }] : []),
  ] };
  const question: WebMessage = { ...answer, role: "user", id: "fixture-question", parts: [
    { type: "text", text: "Can we sketch a winter planting plan for the greenhouse?" },
  ] };
  const stored: WebMessage = { ...answer, id: markerId, role: "system", parts: [{ type: "conversation-marker", kind: "compaction", at: answer.updatedAt,
    operationId: fixtureOperation, trigger: manual ? "manual" : "automatic", status: "succeeded", previewSupported: true,
    tokensBefore: 110_000, tokensAfter: 28_000, tokenCountsExact: false }] };
  const older = longHistory ? Array.from({ length: 20 }, (_, i): WebMessage => ({ ...answer, id: `greenhouse-history-${i}`, parts: [
    { type: "text", text: `Fictional greenhouse log ${i + 1}. The planting beds are being checked for the winter season.` },
  ] })) : [];
  const messages = [...older, question, message, ...(succeeded ? [stored] : [])];
  const markerIds = compactionMarkerIdsForMessages(messages);
  const runtime = useExternalStoreRuntime<WebMessage>({ messages: visibleCompactionMessages(messages),
    convertMessage: value => convertWebMessage(value, { compactionMarkerIds: markerIds }), isRunning: !manual && !succeeded,
    onNew: async () => undefined });
  return <CompactionMotionScope threadId="thread" live={live}>
    <CompactionPreviewScope value={{ threadId: "thread", scopeKey: "fixture-scope", markers: compactionPreviewMarkersForMessages(messages, "thread") }}>
    <AssistantRuntimeProvider runtime={runtime}><main className="chat-panel" style={{ height: "100dvh" }}><ThreadPrimitive.Root className="thread-root">
      <ThreadPrimitive.Viewport className="thread-viewport" autoScroll><div className="message-column">
        <ThreadPrimitive.Messages components={{ AssistantMessage, UserMessage, SystemMessage }} />
        <ManualCompactionMarker thread={active} detail={{ thread: active, messages }} />
      </div></ThreadPrimitive.Viewport>
    </ThreadPrimitive.Root></main></AssistantRuntimeProvider>
  </CompactionPreviewScope></CompactionMotionScope>;
}

const luminance = (color: string): number => {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d")!;
  context.fillStyle = color;
  context.fillRect(0, 0, 1, 1);
  const rgb = [...context.getImageData(0, 0, 1, 1).data].slice(0, 3).map(byte => byte / 255)
    .map(channel => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  return 0.2126 * rgb[0]! + 0.7152 * rgb[1]! + 0.0722 * rgb[2]!;
};
const contrast = (foreground: string, background: string): number => {
  const [a, b] = [luminance(foreground), luminance(background)].sort((first, second) => second - first);
  return (a! + 0.05) / (b! + 0.05);
};

const layouts: [scheme: "light" | "dark", width: number, height: number][] = touch
  ? [["light", 320, 720], ["dark", 320, 720], ["light", 390, 844], ["dark", 390, 844]]
  : [["light", 1440, 1000], ["dark", 1440, 1000]];

it.each(layouts)("advances only on measured output in %s at %ipx", async (scheme, width, height) => {
  const shots = import.meta.env.VITE_COMPACTION_TIMING_SHOTS as string | undefined;
  await page.viewport(width, height);
  await commands.emulateColorScheme(scheme);
  await commands.emulateReducedMotion("reduce");
  const manual = scheme === "light";
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start + 5000);
  const fact = { operationId: fixtureOperation, sequence: 3, stage: "summarize", part: "history", attempt: 1,
    summaryIndex: 1, stageStartedAt: start, sample: { at: start + 5000, characters: 400, targetCharacters: 16000 } } as const;
  try {
    const { rerender } = render(<StagedConversation manual={manual} fact={fact} />);
    const status = await screen.findByText("Summarizing history");
    const bar = screen.getByRole("progressbar");
    const check = async (label: string, percent: number) => {
      expect(bar).toHaveAttribute("aria-valuenow", String(percent));
      expect(screen.getByText(`${percent}%`)).toBeVisible();
      const row = bar.closest<HTMLElement>(".context-compaction-row")!;
      expect(row.scrollWidth).toBe(row.clientWidth);
      expect(row.getBoundingClientRect().right).toBeLessThanOrEqual(width);
      const timing = row.querySelector(".compaction-progress-time")!;
      expect(timing).toHaveAttribute("aria-live", "off");
      expect(contrast(getComputedStyle(timing).color, getComputedStyle(screen.getByRole("main")).backgroundColor)).toBeGreaterThanOrEqual(4.5);
      if (shots) await page.screenshot({ path: `${shots}/${width}-${scheme}-${label}.png` });
    };
    expect(screen.getByText("5s elapsed")).toBeVisible();
    expect(screen.queryByText(/to target/u)).toBeNull();
    await check("early", 21);
    clock.mockReturnValue(start + 132_000);
    const later = { ...fact, sequence: 18, sample: { ...fact.sample, at: Date.now(), characters: 8800, remainingSeconds: 108 } };
    rerender(<StagedConversation manual={manual} fact={later} />);
    const estimate = await screen.findByText("≈2 min to target");
    expect(estimate).toBeVisible();
    expect(estimate.title).toMatch(/current writing speed.*requested summary size.*earlier or later/u);
    expect(estimate.querySelector(".sr-only")).toHaveTextContent(estimate.title);
    expect(screen.getByText("2m 12s elapsed")).toBeVisible();
    expect(screen.getByText("Summarizing history")).toBe(status);
    expect(status).toHaveTextContent(/^Summarizing history$/u);
    await check("later", 44);
    clock.mockReturnValue(start + 246_000);
    fireEvent(document, new Event("visibilitychange"));
    expect(await screen.findByText("4m 6s elapsed")).toBeVisible();
    expect(screen.getByText("Waiting for update")).toBeVisible();
    expect(screen.queryByText(/to target/u)).toBeNull();
    await check("waiting", 44);
    rerender(<StagedConversation manual={manual} fact={{ ...later, sequence: 19,
      sample: { ...later.sample, at: Date.now(), characters: 17_000 } }} />);
    expect(await screen.findByText("63%")).toBeVisible();
    expect(screen.getByText("Still summarizing")).toBeVisible();
    clock.mockReturnValue(start + 300_000);
    fireEvent(document, new Event("visibilitychange"));
    expect(await screen.findByText("5m 0s elapsed")).toBeVisible();
    expect(screen.getByText("Still summarizing")).toBeVisible();
    expect(screen.queryByText("Waiting for update")).toBeNull();
    expect(screen.queryByText(/to target/u)).toBeNull();
    await check("overrun", 63);
    rerender(<StagedConversation manual={manual} fact={{ operationId: fixtureOperation, sequence: 20, stage: "validate", summaryIndex: 1 }} />);
    expect(await screen.findByText("64%")).toBeVisible();
    const retry = { ...fact, sample: undefined, attempt: 2, sequence: 21, summaryIndex: 2, stageStartedAt: Date.now() };
    rerender(<StagedConversation manual={manual} fact={retry} />);
    expect(await screen.findByText("(attempt 2)")).toBeVisible();
    expect(screen.getByText("0s elapsed")).toBeVisible();
    expect(screen.queryByText(/to target/u)).toBeNull();
    await check("retry", 66);
    rerender(<StagedConversation manual={manual} fact={{ ...retry, sequence: 22, sample: { ...later.sample, at: Date.now() } }} />);
    expect(await screen.findByText("74%")).toBeVisible();
    rerender(<StagedConversation manual={manual} fact={{ ...retry, part: "prefix", attempt: 1, sequence: 23, summaryIndex: 3 }} />);
    expect(await screen.findByText("83%")).toBeVisible();
    expect(screen.queryByText(/to target/u)).toBeNull();
    rerender(<StagedConversation manual={manual} succeeded />);
    expect(await screen.findByText("Context compacted")).toBeVisible();
    expect(screen.queryByText(/elapsed/u)).toBeNull();
  } finally { clock.mockRestore(); }
});

it("expires short projections early and never activates future-dated samples on a tick", async () => {
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  const fact = { operationId: fixtureOperation, sequence: 10, stage: "summarize", part: "history", attempt: 1,
    summaryIndex: 1, stageStartedAt: start - 60_000,
    sample: { at: start, characters: 4000, targetCharacters: 6000, remainingSeconds: 30 } } as const;
  const advance = (seconds: number) => {
    clock.mockReturnValue(start + seconds * 1000);
    fireEvent(document, new Event("visibilitychange"));
  };
  try {
    const { rerender } = render(<StagedConversation manual fact={fact} />);
    expect(await screen.findByText("≈30s to target")).toBeVisible();
    const bar = screen.getByRole("progressbar");
    advance(12);
    expect(await screen.findByText("1m 12s elapsed")).toBeVisible();
    expect(screen.queryByText(/to target/u)).toBeNull();
    advance(28);
    expect(await screen.findByText("1m 28s elapsed")).toBeVisible();
    expect(screen.queryByText(/to target/u)).toBeNull();
    expect(bar).toHaveAttribute("aria-valuenow", "49");
    const future = { ...fact, sequence: 11, sample: { ...fact.sample, at: start + 35_000, characters: 4400 } };
    rerender(<StagedConversation manual fact={future} />);
    expect(await screen.findByText("52%")).toBeVisible();
    expect(screen.queryByText(/to target/u)).toBeNull();
    advance(36);
    rerender(<StagedConversation manual fact={future} />);
    expect(await screen.findByText("1m 36s elapsed")).toBeVisible();
    expect(screen.queryByText(/to target/u)).toBeNull();
    expect(bar).toHaveAttribute("aria-valuenow", "52");
    rerender(<StagedConversation manual fact={{ ...future, sequence: 12, sample: { ...future.sample, at: Date.now() } }} />);
    expect(await screen.findByText("≈30s to target")).toBeVisible();
  } finally { clock.mockRestore(); }
});

it("reserves output headroom after validating reused history and expires replayed estimates", async () => {
  const start = Date.now() - 150_000;
  const { rerender } = render(<StagedConversation manual fact={{ operationId: fixtureOperation, sequence: 2,
    stage: "validate", stageStartedAt: start }} />);
  expect(await screen.findByText("16%")).toBeVisible();
  rerender(<StagedConversation manual fact={{ operationId: fixtureOperation, sequence: 9, stage: "summarize",
    stageStartedAt: start, summaryIndex: 1, part: "prefix", attempt: 1,
    sample: { at: start + 90_000, characters: 4000, targetCharacters: 8000, remainingSeconds: 100 } }} />);
  expect(await screen.findByText("42%")).toBeVisible();
  expect(screen.getByText("Waiting for update")).toBeVisible();
  expect(screen.queryByText(/to target/u)).toBeNull();
});

function expectBalancedSavedRules(row: HTMLElement) {
  const pill = row.querySelector(".compaction-pill")!.getBoundingClientRect();
  const before = getComputedStyle(row, "::before");
  const after = getComputedStyle(row, "::after");
  const divider = getComputedStyle(row);
  expect(divider.flexDirection).toBe("row");
  expect(divider.alignItems).toBe("center");
  expect(before.height).toBe("1px");
  expect(after.height).toBe("1px");
  expect(before.backgroundColor).toBe(after.backgroundColor);
  expect(before.clipPath).toBe("inset(0px 12px 0px 0px)");
  expect(after.clipPath).toBe("inset(0px 0px 0px 12px)");
  const left = Number.parseFloat(before.width), right = Number.parseFloat(after.width);
  expect(left).toBeGreaterThan(12);
  expect(left).toBeCloseTo(right, 1);
  expect(left + right + pill.width).toBeCloseTo(row.getBoundingClientRect().width, 1);
  expect(row.getBoundingClientRect().height).toBe(26);
}

it.each(layouts)("keeps both inline variants legible and within bounds in %s at %ipx", async (scheme, width, height) => {
  await page.viewport(width, height);
  await commands.emulateColorScheme(scheme);
  await commands.emulateReducedMotion("reduce");
  const fact = { operationId: fixtureOperation, sequence: 5, stage: "summarize", part: "prefix", attempt: 2 } as const;
  const { rerender } = render(<StagedConversation key="manual" manual fact={fact} />);
  const assertLayout = (row: HTMLElement) => {
    const column = row.closest(".message-column")!;
    expect(row.scrollWidth).toBe(row.clientWidth);
    expect(column.scrollWidth).toBe(column.clientWidth);
    const bounds = row.getBoundingClientRect();
    expect(bounds.left).toBeGreaterThanOrEqual(0);
    expect(bounds.right).toBeLessThanOrEqual(width);
    expect(bounds.top).toBeGreaterThanOrEqual(0);
    expect(bounds.bottom).toBeLessThanOrEqual(height);
    if (touch) expect(bounds.width).toBeGreaterThan(width - 30);
  };
  const assertContrast = (elements: HTMLElement[]) => {
    const panel = screen.getByRole("main");
    const background = getComputedStyle(panel).backgroundColor;
    for (const element of elements) {
      const color = getComputedStyle(element).color;
      expect(contrast(color, background), `${element.textContent}: ${color} on ${background}`).toBeGreaterThanOrEqual(4.5);
    }
  };
  for (const manual of [true, false]) {
    const kind = manual ? "manual" : "automatic";
    const shotDevice = touch ? `phone-${width}` : "desktop";
    rerender(<StagedConversation key={kind} manual={manual} fact={fact} />);
    const active = await screen.findByRole("note", { name: `Compacting context… · ${kind}` });
    expect(screen.getAllByRole("note")).toHaveLength(1);
    assertLayout(active);
    expect(getComputedStyle(active, "::before").content).toBe("none");
    expect(getComputedStyle(active, "::after").content).toBe("none");
    const bar = within(active).getByRole("progressbar");
    expect(contrast(getComputedStyle(bar.firstElementChild!).backgroundColor, getComputedStyle(bar).backgroundColor)).toBeGreaterThanOrEqual(3);
    assertContrast([within(active).getByText("Retrying this turn’s summary"), within(active).getByText("80%"), within(active).getByText(manual ? "Manual compaction" : "Automatic compaction")]);
    // Screenshot dark transcripts too; light 390/1440 cases are captured with the dialog test.
    if (progressShots && scheme === "dark") await page.screenshot({ path: `${progressShots}/compaction-${kind}-live-${shotDevice}-dark.png` });
    rerender(<StagedConversation key={kind} manual={manual} succeeded />);
    const saved = await screen.findByRole("note", { name: `Context compacted · ≈110k → ≈28k tokens · ${kind}` });
    expect(screen.getAllByRole("note")).toHaveLength(1);
    assertLayout(saved);
    expectBalancedSavedRules(saved);
    const action = within(saved).getByRole("button", { name: "Context compacted — view saved summary" });
    expect(action.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    expect(action.getBoundingClientRect().width).toBeGreaterThanOrEqual(44);
    const pill = within(saved).getByText("Context compacted");
    const shape = pill.getBoundingClientRect();
    expect(shape.width).toBeLessThan(160);
    expect(shape.height).toBeGreaterThanOrEqual(24);
    expect(shape.height).toBeLessThanOrEqual(28);
    expect(Math.abs(shape.left + shape.width / 2 - (saved.getBoundingClientRect().left + saved.clientWidth / 2))).toBeLessThan(2);
    expect(saved).toHaveTextContent(/^Context compacted$/);
    expect(action).toHaveAttribute("title", expect.stringContaining("≈110k → ≈28k tokens"));
    assertContrast([pill]);
    if (progressShots && (scheme === "dark" || width === 320)) {
      await page.screenshot({ path: `${progressShots}/compaction-${kind}-saved-${shotDevice}-${scheme}.png` });
    }
  }
});

const foldLayouts = layouts.flatMap(([scheme, width, height]) =>
  [true, false].map((manual): [typeof scheme, number, number, boolean] => [scheme, width, height, manual]));

it.each(foldLayouts)("folds a live card once in %s at %ipx (%ipx high, manual=%s)", async (scheme, width, height, manual) => {
  await page.viewport(width, height);
  await commands.emulateColorScheme(scheme);
  await commands.emulateReducedMotion("no-preference");
  const animate = vi.spyOn(Element.prototype, "animate");
  const active = { operationId: fixtureOperation, sequence: 6, stage: "save" } as const;
  try {
    const { rerender, unmount } = render(<StagedConversation manual={manual} fact={active} />);
    const running = await screen.findByRole("note", { name: /Compacting context/u });
    const from = running.getBoundingClientRect().height;
    rerender(<StagedConversation manual={manual} succeeded />);
    const saved = await screen.findByRole("note", { name: /^Context compacted/u });
    expect(screen.getAllByRole("note")).toHaveLength(1);
    expect(within(saved).getByRole("button", { name: "Context compacted — view saved summary" })).toBeVisible();
    expect(animate).toHaveBeenCalledWith([{ height: `${Math.round(from)}px` }, { height: "26px" }], expect.objectContaining({ duration: 220 }));
    expect(saved.scrollWidth).toBe(saved.clientWidth);
    await waitFor(() => expect(saved.getBoundingClientRect().height).toBe(26));
    await waitFor(() => expectBalancedSavedRules(saved));
    const calls = animate.mock.calls.length;
    unmount();
    render(<StagedConversation manual={manual} succeeded />);
    expect(await screen.findByRole("note", { name: /^Context compacted/u })).toBeVisible();
    expect(animate).toHaveBeenCalledTimes(calls);
  } finally { animate.mockRestore(); }
});

it("keeps an older reading position while compaction completes below it", async () => {
  await page.viewport(touch ? 320 : 1440, 620);
  await commands.emulateReducedMotion("no-preference");
  const fact = { operationId: fixtureOperation, sequence: 6, stage: "save" } as const;
  const { rerender } = render(<StagedConversation manual={false} fact={fact} longHistory />);
  await screen.findByText("Saving summary");
  const viewport = document.querySelector<HTMLElement>(".thread-viewport")!;
  const anchor = screen.getByText(/^Fictional greenhouse log 4\./u);
  await waitFor(() => expect(viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight).toBeLessThan(2));
  viewport.scrollTop = 160;
  fireEvent.scroll(viewport); // Deliver the reader's upward scroll before changing transcript geometry.
  expect(viewport.scrollTop).toBe(160);
  const top = anchor.getBoundingClientRect().top;
  rerender(<StagedConversation manual={false} succeeded longHistory />);
  const saved = await screen.findByRole("note", { name: /^Context compacted/u });
  await waitFor(() => expect(saved.getBoundingClientRect().height).toBe(26));
  expect(viewport.scrollTop).toBe(160);
  expect(anchor.getBoundingClientRect().top).toBe(top);
});

it.each(["reconnect", "reduced motion"] as const)("shows a saved pill instantly after %s", async mode => {
  const animate = vi.spyOn(Element.prototype, "animate");
  const fact = { operationId: fixtureOperation, sequence: 6, stage: "save" } as const;
  try {
    await commands.emulateReducedMotion(mode === "reduced motion" ? "reduce" : "no-preference");
    const { rerender } = render(<StagedConversation manual fact={fact} />);
    expect(await screen.findByText("Saving summary")).toBeVisible();
    if (mode === "reconnect") {
      rerender(<StagedConversation manual fact={fact} live={false} />);
      rerender(<StagedConversation manual fact={fact} />);
    }
    rerender(<StagedConversation manual succeeded />);
    const saved = await screen.findByRole("note", { name: /^Context compacted/u });
    expect(saved.getBoundingClientRect().height).toBe(26);
    expect(animate.mock.instances).not.toContain(saved);
  } finally { animate.mockRestore(); }
});

describe("Stage and saved summary UX", () => {
  it.each([true, false])("keeps real progress monotone and opens an exact, accessible saved summary (manual=%s)", async manual => {
    const width = touch ? 390 : 1440, height = touch ? 844 : 1000;
    await page.viewport(width, height);
    await commands.emulateReducedMotion("reduce");
    await commands.emulateColorScheme("light");
    const sample = [
      "GREENHOUSE PLANNING",
      "Goal\nPlan a small winter planting that can be maintained with one weekly visit.",
      "Decisions\n• Keep the north bed open for winter greens.\n• Use the sheltered shelf for seed starts.\n• Leave the west aisle clear for the watering cart.",
      "Open items\n1. Confirm the irrigation route before ordering supplies.\n2. Compare the seed tray sizes against the shelf measurements.",
      "Next step\nDraft a short supply list. Hold the order until the route and measurements are confirmed.",
    ].join("\n\n");
    const long = `${sample}\n\nArchived reference:\n${"fictionalreference".repeat(220)}`;
    const preview = { text: sample, redacted: true, tokensBefore: 110_000, tokensAfter: 28_000, tokenCountsExact: false };
    apiMock.compactionPreview.mockResolvedValueOnce(preview).mockResolvedValueOnce({ ...preview, text: long });
    const { rerender } = render(<StagedConversation manual={manual} fact={{ operationId: fixtureOperation, sequence: 1, stage: "prepare" }} />);
    const bar = await screen.findByRole("progressbar", { name: "Context compaction progress" });
    expect(bar).toHaveAttribute("aria-valuenow", "12");
    expect(screen.getByText("Preparing context")).toBeVisible();
    rerender(<StagedConversation manual={manual} fact={{ operationId: fixtureOperation, sequence: 2, stage: "summarize", part: "history", attempt: 1 }} />);
    expect(await screen.findByText("Summarizing history")).toBeVisible();
    rerender(<StagedConversation manual={manual} fact={{ operationId: fixtureOperation, sequence: 3, stage: "validate" }} />);
    await waitFor(() => expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "80"));
    rerender(<StagedConversation manual={manual} fact={{ operationId: fixtureOperation, sequence: 4, stage: "summarize", part: "prefix", attempt: 1 }} />);
    expect(await screen.findByText("Summarizing the start of this turn")).toBeVisible();
    expect(bar).toHaveAttribute("aria-valuenow", "80");
    rerender(<StagedConversation manual={manual} fact={{ operationId: fixtureOperation, sequence: 5, stage: "summarize", part: "prefix", attempt: 2 }} />);
    expect(await screen.findByText("Retrying this turn’s summary")).toHaveTextContent("Retrying this turn’s summary (attempt 2)");
    expect(bar).toHaveAttribute("aria-valuenow", "80");
    rerender(<StagedConversation manual={manual} fact={{ operationId: fixtureOperation, sequence: 2, stage: "prepare" }} />);
    expect(await screen.findByText("Retrying this turn’s summary")).toHaveTextContent("Retrying this turn’s summary (attempt 2)");
    expect(screen.getByText("(attempt 2)")).toBeVisible();
    expect(screen.getByText("80%")).toBeVisible();
    const kind = manual ? "manual" : "automatic", device = touch ? "phone" : "desktop";
    if (progressShots) await page.screenshot({ path: `${progressShots}/compaction-${kind}-live-${device}.png` });
    rerender(<StagedConversation manual={manual} fact={{ operationId: fixtureOperation, sequence: 6, stage: "save" }} />);
    await waitFor(() => expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "94"));
    expect(screen.getByText("Saving summary")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Context compacted — view saved summary" })).not.toBeInTheDocument();
    expect(Number.parseFloat(getComputedStyle(screen.getByRole("progressbar").firstElementChild!).transitionDuration)).toBeLessThan(0.01);
    expect(apiMock.compactionPreview).not.toHaveBeenCalled();
    rerender(<StagedConversation manual={manual} succeeded />);
    const trigger = await screen.findByRole("button", { name: "Context compacted — view saved summary" });
    expect(screen.getAllByRole("note", { name: /Context compacted/u })).toHaveLength(1);
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(trigger.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    if (progressShots) await page.screenshot({ path: `${progressShots}/compaction-${kind}-saved-${device}.png` });
    if (touch) await commands.tapReplyOption("Context compacted — view saved summary");
    else {
      trigger.focus();
      const pill = within(trigger).getByText("Context compacted");
      expect(getComputedStyle(pill).outlineStyle).toBe("solid");
      await userEvent.keyboard("{Enter}");
    }
    const dialog = await screen.findByRole("dialog", { name: "Saved compaction summary" });
    const close = within(dialog).getByRole("button", { name: "Close saved summary" });
    await waitFor(() => expect(close).toHaveFocus());
    expect(await within(dialog).findByText("≈82k")).toBeVisible();
    expect(within(dialog).getByText("Some private details were removed.")).toBeVisible();
    expect(apiMock.compactionPreview).toHaveBeenCalledExactlyOnceWith("thread", markerId, expect.any(AbortSignal));
    const body = within(dialog).getByRole("region", { name: "Saved summary content" });
    expect(body.clientWidth).toBeLessThan(width);
    expect(body.scrollWidth).toBe(body.clientWidth);
    expect(body.querySelector("pre")?.textContent).toBe(sample);
    if (progressShots) await page.screenshot({ path: `${progressShots}/compaction-${kind}-preview-${device}.png` });
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    if (!touch) await waitFor(() => expect(trigger).toHaveFocus());
    expect(document.querySelector(".compaction-preview-text")).toBeNull();

    // Deliberately test the pathological unbroken line on a separate read.
    if (touch) await commands.tapReplyOption("Context compacted — view saved summary");
    else await userEvent.keyboard("{Enter}");
    const stressDialog = await screen.findByRole("dialog", { name: "Saved compaction summary" });
    await within(stressDialog).findByText(/Archived reference:/u);
    const stressBody = within(stressDialog).getByRole("region", { name: "Saved summary content" });
    expect(stressBody.querySelector("pre")?.textContent).toBe(long);
    expect(stressBody.scrollWidth).toBe(stressBody.clientWidth);
    expect(stressBody.scrollHeight).toBeGreaterThan(stressBody.clientHeight);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(stressDialog).not.toBeInTheDocument());
    await commands.emulateColorScheme(null);
  });
});
