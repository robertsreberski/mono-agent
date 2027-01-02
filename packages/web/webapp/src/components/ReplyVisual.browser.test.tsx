import {
  AssistantRuntimeProvider,
  ThreadPrimitive,
  useExternalStoreRuntime,
} from "@assistant-ui/react";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, server, userEvent } from "@vitest/browser/context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import { DATA_MODE_STORAGE_KEY, resetDataModeSession } from "../data-mode";
import { resetFigureSizes } from "../figure-sizes";
import { convertWebMessage } from "../runtime";
import extraRest from "../test/visuals/extra-rest.html?raw";
import growth from "../test/visuals/growth.html?raw";
import headline from "../test/visuals/headline.html?raw";
import layout from "../test/visuals/layout.html?raw";
import options from "../test/visuals/options.html?raw";
import timeline from "../test/visuals/timeline.html?raw";
import trend from "../test/visuals/trend.html?raw";
import { agent, bootstrap, thread } from "../test/fixtures";
import type { MessagePart, WebMessage } from "../types";
import { liveVisualCount } from "../visual-instances";
import { clearReplyImageBlobs } from "./reply-image-cache";
import { ReplyAccessProvider } from "./reply-access";
import "../styles.css";
import { AssistantMessage, SystemMessage, UserMessage } from "./Messages";
// The visual kit's gallery and the guide's examples, in this file so they never run beside it.
import "./reply-visual-kit.browser-cases";

interface VisualTree {
  readonly hosts: number;
  readonly text: string;
  readonly height: number;
  readonly children: readonly VisualTree[];
}

/** What `inspectReplyVisuals` reads inside each visual frame (scripts/reply-visual-browser-command.ts). */
interface VisualFrameReport {
  readonly url: string;
  readonly overflowX: number;
  readonly width: number;
  readonly height: number;
  readonly kit: boolean;
  readonly bodyDisplay: string;
  readonly standards: boolean;
  readonly lang: string;
  readonly theme: string | undefined;
  readonly scheme: string;
  readonly textColor: string;
  readonly origin: string;
  readonly evalWorks: boolean;
  readonly diagramImages: number;
  readonly statRows: number;
  readonly chartWidth: number | undefined;
  readonly nested: readonly { readonly preamble: boolean; readonly frameHeight: number; readonly contentHeight: number; readonly textColor: string }[];
  readonly networkBlocked: boolean;
}

declare module "@vitest/browser/context" {
  interface BrowserCommands {
    emulateColorScheme(colorScheme: "light" | "dark" | null): Promise<void>;
    emulateReducedMotion(reducedMotion: "reduce" | "no-preference" | null): Promise<void>;
    emulateForcedColors(forcedColors: "active" | "none" | null): Promise<void>;
    prepareCapabilityScreenshots(unscaled?: boolean): Promise<void>;
    parkPointer(): Promise<void>;
    routeReplyVisuals(routes: {
      readonly pages: Readonly<Record<string, string>>;
      readonly theme?: "evergreen" | "ocean" | "plum" | "terracotta";
      readonly unreachable?: readonly string[];
      readonly expiredTokens?: readonly string[];
      readonly busyAfterMs?: number;
    }): Promise<void>;
    replyVisualRequests(): Promise<string[]>;
    inspectReplyVisuals(): Promise<VisualFrameReport[]>;
    reachEndOfReplyVisuals(): Promise<{
      readonly url: string;
      readonly viewport: number;
      readonly scrollHeight: number;
      readonly scrollable: boolean;
      readonly endReachable: boolean;
      readonly nested: readonly { readonly viewport: number; readonly scrollHeight: number; readonly scrollable: boolean; readonly endReachable: boolean }[];
    }[]>;
    pressEscapeInReplyVisual(): Promise<void>;
    replyVisualTrees(): Promise<VisualTree[]>;
    checkVisualServer(bootstrap: object, detail: object, uploadId: string, html: string): Promise<{
      readonly status: number | undefined;
      readonly csp: string | undefined;
      readonly connectionAllowlist: string | undefined;
      readonly ready: boolean;
      readonly fetchBlocked: boolean;
      readonly controlled: boolean;
      readonly readyControlled: boolean;
      readonly violations: readonly string[];
    }>;
    recordVisualSound(): Promise<void>;
    tapInReplyVisual(id: string, name: string, nth?: number): Promise<void>;
    visualSound(id: string, nth?: number): Promise<{
      readonly log: readonly string[];
      readonly paused: readonly boolean[];
      readonly audioSession: boolean;
      readonly nativeResume: boolean;
      readonly out: string;
    }>;
    focusInsideReplyVisual(): Promise<{ readonly tag: string; readonly left: number; readonly right: number; readonly top: number; readonly padding: string }>;
  }
}

/**
 * Screenshot evidence is opt-in: `VITE_REPLY_VISUAL_SHOTS=<absolute dir>`.
 * CI runs the same assertions without writing anything.
 */
const shotDirectory = import.meta.env.VITE_REPLY_VISUAL_SHOTS as string | undefined;
const webkit = server.browser === "webkit";

vi.mock("../console-store", () => ({
  useConsoleStore: () => ({
    connection: "live",
    effectiveModel: "provider:primary",
    loadCronRunActivity: vi.fn(),
    selectedAgent: null,
    selectedThread: null,
    transcriptMovedAt: () => 0,
  }),
  useUploadLimits: () => ({ maxFileBytes: 20, maxFilesPerTurn: 10, maxTurnBytes: 100, accept: ["image/png"] }),
}));

const SIGNED = "s".repeat(43);
const EXPIRED = "e".repeat(43);
const FRESH = "f".repeat(43);
const later = () => String(Math.floor(Date.now() / 1000) + 600);

type Attachment = Extract<MessagePart, { readonly type: "attachment" }>;

const idFor = (index: number) => `7a1c2a4e-9b0d-4e5f-8a7b-1c2d3e4f${String(index).padStart(4, "0")}`;

function visualPart(id: string, html: string, extra: Partial<Attachment> = {}): Attachment {
  return {
    type: "attachment",
    id,
    artifactId: `artifact-${id}`,
    name: `${id.slice(-4)}.html`,
    mediaType: "text/html",
    sizeBytes: new TextEncoder().encode(html).byteLength,
    integrityId: `sha256:${id.replaceAll("-", "").padEnd(64, "0")}`,
    contentUrl: `/api/v1/threads/thread/messages/reply/reply-attachments/${id}/content?expires=${later()}&token=${SIGNED}`,
    ...extra,
  };
}

const question: WebMessage = {
  id: "question", threadId: "thread", role: "user", status: "complete", attachments: [],
  createdAt: "2026-12-31T09:59:50.000Z", updatedAt: "2026-12-31T09:59:50.000Z",
  parts: [{ type: "text", text: "Why did search get slower in 0.44?" }],
};

const reply = (text: string, parts: readonly MessagePart[]): WebMessage => ({
  id: "reply", threadId: "thread", role: "assistant", status: "complete", attachments: [],
  createdAt: "2026-12-31T10:00:00.000Z", updatedAt: "2026-12-31T10:00:09.000Z", finishedAt: "2026-12-31T10:00:09.000Z",
  parts: [{ type: "text", text }, ...parts],
});

const refreshAttachment = vi.fn(async (partId: string): Promise<Attachment> => {
  const found = current?.parts.find((part) => part.type === "attachment" && part.id === partId) as Attachment | undefined;
  if (found === undefined) throw new Error("unknown part");
  const { storedUrl: _stored, ...rest } = found;
  return { ...rest, contentUrl: `/api/v1/threads/thread/messages/reply/reply-attachments/${partId}/content?expires=${later()}&token=${FRESH}` };
});
let current: WebMessage | undefined;

function Harness({ message }: { readonly message: WebMessage }) {
  const runtime = useExternalStoreRuntime<WebMessage>({
    messages: [question, message],
    convertMessage: (value) => convertWebMessage(value),
    onNew: async () => undefined,
  });
  return (
    <div className="message-column" data-testid="column" style={{ background: "var(--panel)", color: "var(--text)" }}>
      <ReplyAccessProvider refreshAttachment={refreshAttachment}>
        <AssistantRuntimeProvider runtime={runtime}>
          <ThreadPrimitive.Root>
            <ThreadPrimitive.Messages components={{ AssistantMessage, SystemMessage, UserMessage }} />
          </ThreadPrimitive.Root>
        </AssistantRuntimeProvider>
      </ReplyAccessProvider>
    </div>
  );
}

function show(message: WebMessage) {
  current = message;
  document.body.style.margin = "0";
  document.body.style.background = "var(--panel)";
  return render(<Harness message={message} />);
}

const readyFrames = () => [...document.querySelectorAll<HTMLIFrameElement>("iframe.reply-visual:not(.is-waiting)")];

async function waitForReady(count: number, timeout = 10_000): Promise<HTMLIFrameElement[]> {
  await waitFor(() => expect(readyFrames()).toHaveLength(count), { timeout });
  return readyFrames();
}

const openingKeys = () => Object.keys(localStorage).filter((key) => key.startsWith("mono-agent.visual-opening."));

beforeEach(() => {
  refreshAttachment.mockClear();
});

afterEach(async () => {
  cleanup();
  clearReplyImageBlobs();
  vi.restoreAllMocks();
  localStorage.clear();
  resetDataModeSession();
  resetFigureSizes();
  delete document.documentElement.dataset.consoleTheme;
  await commands.emulateColorScheme(null);
  await commands.emulateReducedMotion(null);
  if (!webkit) await commands.emulateForcedColors(null);
});

const PROTOTYPES = { headline, trend, growth, timeline, options, layout, "extra-rest": extraRest } as const;
const NAMES = Object.keys(PROTOTYPES) as (keyof typeof PROTOTYPES)[];

describe("HTML visuals written in place", () => {
  it.each(webkit ? [[390, "dark"]] as const : [[320, "light"], [320, "dark"], [390, "light"], [390, "dark"], [1440, "light"], [1440, "dark"]] as const)(
    "draws the seven prototype visuals at %ipx (%s) at their natural height, with nothing sideways",
    async (width, scheme) => {
      await page.viewport(width, 1000);
      await commands.emulateColorScheme(scheme);
      // Two replies, because no more than six visuals run at once.
      for (const batch of [NAMES.slice(0, 4), NAMES.slice(4)]) {
        const parts = batch.map((name) => visualPart(idFor(NAMES.indexOf(name)), PROTOTYPES[name]));
        await commands.routeReplyVisuals({ pages: Object.fromEntries(parts.map((part, index) => [part.id, PROTOTYPES[batch[index]!]])) });
        const view = show(reply(batch.map((name, index) => `![${name}](reply-part:${parts[index]!.id})`).join("\n\n"), parts));
        const frames = await waitForReady(batch.length);
        // Each frame is as tall as its page reports.
        await waitFor(async () => {
          const reports = await commands.inspectReplyVisuals();
          expect(reports).toHaveLength(batch.length);
          for (const report of reports) {
            const frame = frames.find((candidate) => report.url.includes(candidate.getAttribute("src")!))!;
            expect(Math.abs(frame.getBoundingClientRect().height - report.height)).toBeLessThanOrEqual(1);
          }
        });
        for (const report of await commands.inspectReplyVisuals()) {
          const name = batch.find((candidate) => report.url.includes(idFor(NAMES.indexOf(candidate))))!;
          expect([name, report.overflowX]).toEqual([name, 0]);
          // Three stats across never wrap two plus one, down to 320px.
          expect([name, report.statRows]).toEqual([name, Math.min(report.statRows, 1)]);
          expect(report.standards).toBe(true);
          expect(report.scheme).toBe(scheme);
          // Light text on dark, dark text on light: the console's own colours.
          const [red] = report.textColor.match(/\d+/gu)!.map(Number);
          expect(scheme === "dark" ? red! > 200 : red! < 60).toBe(true);
          expect(report.origin).toBe("null");
          expect(report.evalWorks).toBe(true);
          expect(report.networkBlocked).toBe(true);
          expect(report.theme).toBe("evergreen");
          if (name === "layout") {
            // A whole document keeps its own styling: no kit, its own lang.
            expect(report.kit).toBe(false);
            expect(report.bodyDisplay).not.toBe("flex");
            expect(report.lang).toBe("en");
          } else {
            expect(report.kit).toBe(true);
            expect(report.bodyDisplay).toBe("flex");
          }
        }
        // The answer itself never scrolls sideways.
        const column = document.querySelector<HTMLElement>("[data-testid='column']")!;
        expect(column.scrollWidth).toBeLessThanOrEqual(column.clientWidth);
        view.unmount();
      }
    },
  );

  it("keeps three headline numbers on one row at 320px and the trend line within 640px", async () => {
    await page.viewport(webkit ? 390 : 320, 900);
    const parts = [visualPart(idFor(0), headline), visualPart(idFor(1), trend)];
    await commands.routeReplyVisuals({ pages: { [idFor(0)]: headline, [idFor(1)]: trend } });
    show(reply(`![Headline](reply-part:${idFor(0)})\n\n![Trend](reply-part:${idFor(1)})`, parts));
    await waitForReady(2);
    await waitFor(async () => {
      const reports = await commands.inspectReplyVisuals();
      const stats = reports.find((report) => report.url.includes(idFor(0)))!;
      expect(stats.statRows).toBe(1);
    });
    await page.viewport(1440, 900);
    await waitFor(async () => {
      const reports = await commands.inspectReplyVisuals();
      const chart = reports.find((report) => report.url.includes(idFor(1)))!;
      expect(chart.width).toBeGreaterThan(800);
      // At 1440 the line stops at 640px instead of running wide and flat.
      expect(chart.chartWidth).toBe(640);
      expect(reports.every((report) => report.overflowX === 0)).toBe(true);
    });
  });

  it("shows a file card below the answer for an HTML file nobody referenced", async () => {
    const part = visualPart(idFor(0), headline);
    await commands.routeReplyVisuals({ pages: { [part.id]: headline } });
    show(reply("The numbers are attached.", [part]));
    await screen.findByRole("region", { name: `File attachment: ${part.name}` });
    expect(document.querySelector("iframe")).toBeNull();
    expect(await commands.replyVisualRequests()).toEqual([]);
  });

  it("opens a visual in a sentence from a chip, in the Expand dialog", async () => {
    const part = visualPart(idFor(0), headline);
    await commands.routeReplyVisuals({ pages: { [part.id]: headline } });
    show(reply(`See ![Latency summary](reply-part:${part.id}) for the numbers.`, [part]));
    const chip = await screen.findByRole("button", { name: /Latency summary/u });
    expect(chip.closest("p")).not.toBeNull();
    expect(document.querySelector("iframe")).toBeNull();
    chip.click();
    const dialog = await screen.findByRole("dialog", { name: "Latency summary" });
    await waitForReady(1);
    expect(dialog.querySelector("iframe.reply-visual")).not.toBeNull();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(chip));
  });

  it("reloads the visual when the palette changes", async () => {
    const part = visualPart(idFor(0), headline);
    await commands.routeReplyVisuals({ pages: { [part.id]: headline } });
    show(reply(`![Headline](reply-part:${part.id})`, [part]));
    await waitForReady(1);
    expect(await commands.replyVisualRequests()).toEqual([expect.stringMatching(/\/visual\?expires=\d+&token=s+&theme=evergreen$/u)]);
    document.documentElement.dataset.consoleTheme = "ocean";
    await waitFor(async () => expect((await commands.replyVisualRequests()).at(-1)).toMatch(/theme=ocean$/u));
    await waitForReady(1);
  });

  it("loads a restored transcript's visual from the durable route", async () => {
    const uploadId = "c3f6a7d2-1b2c-4d5e-8f90-0a1b2c3d4e5f";
    const { contentUrl: _signed, ...stored } = visualPart(idFor(0), headline);
    const part: Attachment = { ...stored, storedUrl: `/api/v1/uploads/${uploadId}/content` };
    await commands.routeReplyVisuals({ pages: { [uploadId]: headline } });
    show(reply(`![Headline](reply-part:${part.id})`, [part]));
    await waitForReady(1);
    expect(await commands.replyVisualRequests()).toEqual([`/api/v1/uploads/${uploadId}/visual?theme=evergreen`]);
    expect(refreshAttachment).not.toHaveBeenCalled();
  });

  it("mints a capability again when the signed address has expired", async () => {
    const part = visualPart(idFor(0), headline, {
      contentUrl: `/api/v1/threads/thread/messages/reply/reply-attachments/${idFor(0)}/content?expires=${later()}&token=${EXPIRED}`,
    });
    await commands.routeReplyVisuals({ pages: { [part.id]: headline }, expiredTokens: [EXPIRED] });
    show(reply(`![Headline](reply-part:${part.id})`, [part]));
    await waitForReady(1, 10_000);
    const requests = await commands.replyVisualRequests();
    expect(requests).toHaveLength(2);
    expect(requests[0]).toContain(`token=${EXPIRED}`);
    expect(requests[1]).toContain(`token=${FRESH}`);
    expect(refreshAttachment).toHaveBeenCalledTimes(1);
  });

  it("mints before use when the signed address is about to expire", async () => {
    const soon = String(Math.floor(Date.now() / 1000) + 10);
    const part = visualPart(idFor(0), headline, {
      contentUrl: `/api/v1/threads/thread/messages/reply/reply-attachments/${idFor(0)}/content?expires=${soon}&token=${SIGNED}`,
    });
    await commands.routeReplyVisuals({ pages: { [part.id]: headline } });
    show(reply(`![Headline](reply-part:${part.id})`, [part]));
    await waitForReady(1);
    expect(await commands.replyVisualRequests()).toEqual([expect.stringContaining(`token=${FRESH}`)]);
  });

  it("shows the failure line with Retry for a page that cannot be reached", async () => {
    if (shotDirectory) await commands.prepareCapabilityScreenshots(true);
    await page.viewport(1440, 900);
    const part = visualPart(idFor(0), headline);
    await commands.routeReplyVisuals({ pages: { [part.id]: headline }, unreachable: [part.id] });
    show(reply(`Latency first:\n\n![Latency by release](reply-part:${part.id})\n\nThen the rest.`, [part]));
    const note = await screen.findByText("Couldn’t load this visual.", {}, { timeout: 10_000 });
    expect(await commands.replyVisualRequests()).toHaveLength(2);
    expect(document.querySelector("iframe")).toBeNull();
    if (shotDirectory) {
      await page.screenshot({ path: `${shotDirectory}/visual-failed-desktop-light.png`, element: document.querySelector<HTMLElement>("[data-testid='column']")! });
    }
    await commands.routeReplyVisuals({ pages: { [part.id]: headline } });
    within(note.closest(".reply-visual-failed") as HTMLElement).getByRole("button", { name: "Retry" }).click();
    await waitForReady(1);
  });
});

describe("the note that catches a visual that froze the tab", () => {
  it("lets two visuals and the dialog each clear their own note", async () => {
    const parts = [visualPart(idFor(0), headline), visualPart(idFor(1), timeline)];
    await commands.routeReplyVisuals({ pages: { [idFor(0)]: headline, [idFor(1)]: timeline } });
    show(reply(`![Headline](reply-part:${idFor(0)})\n\n![Timeline](reply-part:${idFor(1)})`, parts));
    // Written before each page navigates; gone once each says it is alive.
    await waitFor(() => expect(openingKeys()).toHaveLength(2), { timeout: 1_000 });
    await waitForReady(2);
    await waitFor(() => expect(openingKeys()).toEqual([]), { timeout: 5_000 });
    screen.getByRole("button", { name: "Expand Headline" }).click();
    await waitFor(() => expect(openingKeys()).toEqual([`mono-agent.visual-opening.${parts[0]!.integrityId}`]), { timeout: 1_000 });
    await waitForReady(3);
    await waitFor(() => expect(openingKeys()).toEqual([]), { timeout: 5_000 });
  });

  it("waits for a tap when a visual did not finish opening last time", async () => {
    const part = visualPart(idFor(0), headline);
    localStorage.setItem(`mono-agent.visual-opening.${part.integrityId}`, "1");
    await commands.routeReplyVisuals({ pages: { [part.id]: headline } });
    show(reply(`![Headline](reply-part:${part.id})`, [part]));
    const gate = await screen.findByRole("button", { name: "Open Headline. It didn’t finish loading last time" });
    expect(gate).toHaveTextContent("Didn’t finish loading last time. Tap to open");
    await new Promise((settle) => setTimeout(settle, 300));
    expect(await commands.replyVisualRequests()).toEqual([]);
    gate.click();
    await waitForReady(1);
    await waitFor(() => expect(openingKeys()).toEqual([]), { timeout: 5_000 });
  });
});

describe("how many visuals run", () => {
  it("unloads the farthest when a seventh opens, keeping its height", async () => {
    await page.viewport(1440, 900);
    const line = "<p>One line of a small visual.</p>";
    const parts = Array.from({ length: 7 }, (_, index) => visualPart(idFor(index), line));
    await commands.routeReplyVisuals({ pages: Object.fromEntries(parts.map((part) => [part.id, line])) });
    show(reply(parts.map((part, index) => `![Visual ${index + 1}](reply-part:${part.id})`).join("\n\n"), parts));
    await waitFor(() => {
      expect(liveVisualCount()).toBe(6);
      expect(readyFrames()).toHaveLength(6);
      expect(document.querySelectorAll(".reply-visual-gate.is-quiet")).toHaveLength(1);
    }, { timeout: 10_000 });
    const quiet = document.querySelector<HTMLButtonElement>(".reply-visual-gate.is-quiet")!;
    expect(quiet.getBoundingClientRect().height).toBeGreaterThan(20);
    // Still near the view, so only a tap brings it back; then another makes room.
    expect(quiet.getAttribute("aria-label")).toMatch(/^Open Visual \d$/u);
    quiet.click();
    await waitFor(() => {
      expect(readyFrames()).toHaveLength(6);
      expect(liveVisualCount()).toBe(6);
      expect(document.querySelectorAll(".reply-visual-gate.is-quiet")).toHaveLength(1);
      expect(document.querySelector(".reply-visual-gate.is-quiet")).not.toBe(quiet);
    }, { timeout: 10_000 });
  });

  it("opens visuals up to 32 KiB on their own in Lean mode and asks for larger ones", async () => {
    localStorage.setItem(DATA_MODE_STORAGE_KEY, "lean");
    resetDataModeSession();
    const small = visualPart(idFor(0), headline);
    const large = visualPart(idFor(1), headline, { sizeBytes: 40 * 1024 });
    await commands.routeReplyVisuals({ pages: { [small.id]: headline, [large.id]: headline } });
    show(reply(`![Small](reply-part:${small.id})\n\n![Large](reply-part:${large.id})`, [small, large]));
    await waitForReady(1);
    const gate = screen.getByRole("button", { name: "Open Large, 40 KiB" });
    expect(gate).toHaveTextContent("Tap to open · 40 KiB");
    expect(await commands.replyVisualRequests()).toHaveLength(1);
    gate.click();
    await waitForReady(2);
  });
});

describe("pages inside a visual", () => {
  it("styles and fits a nested page, and draws a Mermaid block", async () => {
    const html = [
      "<h4>Outer page</h4>",
      "<iframe srcdoc=\"<div class='grid' style='--min:96px'><div class='stat'><small>Inner page</small><b>42 ms</b></div><div class='stat'><small>Errors</small><b>0.4%</b></div></div>\"></iframe>",
      "<pre class=\"mermaid\">flowchart LR\n  accTitle: Ranking path\n  A[Query] --> B[Rank v2] --> C[Results]</pre>",
    ].join("\n");
    const part = visualPart(idFor(0), html);
    await commands.routeReplyVisuals({ pages: { [part.id]: html } });
    show(reply(`![Nested](reply-part:${part.id})`, [part]));
    await waitForReady(1);
    await waitFor(async () => {
      const [outer] = await commands.inspectReplyVisuals();

      expect(outer!.nested).toHaveLength(1);
      const [inner] = outer!.nested;
      expect(inner!.preamble).toBe(true);
      expect(inner!.textColor).toBe(outer!.textColor);
      expect(Math.abs(inner!.frameHeight - inner!.contentHeight)).toBeLessThanOrEqual(1);
      expect(outer!.diagramImages).toBe(1);
    }, { timeout: 15_000 });
  });
});

describe("keyboard, motion and colour", () => {
  it("makes a visual with controls a tab stop, with room for its focus ring", async () => {
    const part = visualPart(idFor(0), growth);
    await commands.routeReplyVisuals({ pages: { [part.id]: growth } });
    show(reply(`![Growth](reply-part:${part.id})`, [part]));
    const [frame] = await waitForReady(1);
    expect(frame!.tabIndex).toBe(0);
    const focused = await commands.focusInsideReplyVisual();
    expect(focused.padding).toBe("4px");
    // 2px ring at a 2px offset fits inside the 4px safe edge.
    expect(focused.left).toBeGreaterThanOrEqual(4);
    expect(focused.top).toBeGreaterThanOrEqual(4);
    // ...and the frame's content still lines up with the prose.
    const column = document.querySelector<HTMLElement>(".message-assistant .markdown")!.getBoundingClientRect();
    expect(Math.round(frame!.getBoundingClientRect().left)).toBe(Math.round(column.left) - 4);
  });

  it("opens Expand and More from the keyboard, and gives focus back", async () => {
    const part = visualPart(idFor(0), headline);
    await commands.routeReplyVisuals({ pages: { [part.id]: headline } });
    vi.spyOn(api, "replyAttachmentContent").mockImplementation(async () => new Response(headline, {
      headers: { "content-length": String(part.sizeBytes), "x-mono-agent-integrity-id": part.integrityId },
    }));
    show(reply(`![Headline](reply-part:${part.id})`, [part]));
    await waitForReady(1);
    const expand = screen.getByRole("button", { name: "Expand Headline" });
    expand.focus();
    await userEvent.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog", { name: "Headline" });
    await waitForReady(2);
    expect(liveVisualCount()).toBe(2);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(expand));
    expect(dialog.isConnected).toBe(false);
    expect(liveVisualCount()).toBe(1);

    const more = screen.getByRole("button", { name: "More actions for Headline" });
    more.focus();
    await userEvent.keyboard("{Enter}");
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Reload", "Hide", "View source", "Download file"]);
    await userEvent.keyboard("{ArrowDown}");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(more));

    more.click();
    (await screen.findByRole("menuitem", { name: "Hide" })).click();
    await waitFor(() => expect(document.querySelector("iframe")).toBeNull());
    more.click();
    (await screen.findByRole("menuitem", { name: "Show" })).click();
    await waitForReady(1);

    more.click();
    (await screen.findByRole("menuitem", { name: "View source" })).click();
    const source = await screen.findByRole("dialog", { name: "Source of Headline" });
    await waitFor(() => expect(source.querySelector("pre code")).toHaveTextContent("p95 on /search"));
  });

  it.skipIf(webkit)("stops the placeholder pulsing for reduced motion and outlines the gate in forced colours", async () => {
    await commands.emulateReducedMotion("reduce");
    await commands.emulateForcedColors("active");
    const loading = visualPart(idFor(0), headline);
    const large = visualPart(idFor(1), headline, { sizeBytes: 3 * 1024 * 1024 });
    await commands.routeReplyVisuals({ pages: {}, unreachable: [loading.id] });
    show(reply(`![Loading](reply-part:${loading.id})\n\n![Large](reply-part:${large.id})`, [loading, large]));
    const pending = await waitFor(() => document.querySelector<HTMLElement>(".reply-visual-pending")!);
    expect(getComputedStyle(pending).animationName).toBe("none");
    const gate = await screen.findByRole("button", { name: "Open Large, 3.0 MiB" });
    expect(getComputedStyle(gate).borderTopStyle).toBe("solid");
    expect(getComputedStyle(gate).borderTopWidth).toBe("1px");
  });
});

/** An invented screenshot: a settings form, drawn in the browser. */
async function picture(width: number, height: number, label: string, accent: string): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d")!;
  context.fillStyle = "#f4f5f2";
  context.fillRect(0, 0, width, height);
  context.fillStyle = accent;
  context.fillRect(0, 0, width, Math.round(height * 0.09));
  context.fillStyle = "#ffffff";
  context.font = `${Math.round(height * 0.04)}px sans-serif`;
  context.fillText(label, Math.round(width * 0.05), Math.round(height * 0.06));
  context.fillStyle = "#d9ddd6";
  for (let row = 0; row < 5; row += 1) {
    context.fillRect(Math.round(width * 0.05), Math.round(height * (0.16 + row * 0.12)), Math.round(width * 0.9), Math.round(height * 0.07));
  }
  return await new Promise<Blob>((resolve) => canvas.toBlob((blob) => resolve(blob!), "image/png"));
}

describe("a whole answer with a visual, a diagram and pictures", () => {
  async function renderAnswer(width: number, scheme: "light" | "dark") {
    if (shotDirectory) await commands.prepareCapabilityScreenshots(true);
    await page.viewport(width, 1900);
    await commands.emulateColorScheme(scheme);
    const chart = visualPart(idFor(0), trend);
    const before = await picture(390, 844, "Goal · before", "#a46618");
    const after = await picture(1280, 800, "Goal · after", "#24725f");
    const images = new Map([[idFor(1), before], [idFor(2), after]]);
    const image = (id: string, name: string, blob: Blob): Attachment => ({
      ...visualPart(id, ""), name, mediaType: "image/png", sizeBytes: blob.size,
    });
    const parts = [chart, image(idFor(1), "goal-before.png", before), image(idFor(2), "goal-after.png", after)];
    vi.spyOn(api, "replyAttachmentContent").mockImplementation(async (url) => {
      const id = /reply-attachments\/([^/]+)\/content/u.exec(url)![1]!;
      const blob = images.get(id)!;
      const part = parts.find((candidate) => candidate.id === id)!;
      return new Response(blob, { headers: { "content-type": "image/png", "content-length": String(blob.size), "x-mono-agent-integrity-id": part.integrityId } });
    });
    await commands.routeReplyVisuals({ pages: { [chart.id]: trend } });
    const text = [
      "Release 0.44 doubled search latency. The cause is the new ranking step, which now runs before the cache lookup.",
      "",
      `![Latency by release](reply-part:${chart.id})`,
      "",
      "The request path gained one hop:",
      "",
      "```mermaid\nflowchart LR\n  accTitle: Search request path in 0.44\n  A[Query] --> B[Parse] --> C[Rank v2] --> D[Cache] --> E[Results]\n```",
      "",
      "Settings page, before and after:",
      "",
      `![Before](reply-part:${idFor(1)}) ![After](reply-part:${idFor(2)})`,
      "",
      "Rolling back the ranking step takes a day; caching rank scores takes four.",
    ].join("\n");
    show(reply(text, parts));
    await waitForReady(1);
    await waitFor(() => {
      expect(document.querySelector("img.reply-diagram")).not.toBeNull();
      const pictures = [...document.querySelectorAll<HTMLImageElement>(".reply-images img")];
      expect(pictures).toHaveLength(2);
      expect(pictures.every((shown) => shown.complete && shown.naturalWidth > 0)).toBe(true);
    }, { timeout: 15_000 });
    await commands.parkPointer();
    return document.querySelector<HTMLElement>("[data-testid='column']")!;
  }

  it.each(webkit ? [[390, "phone", "dark"]] as const : [[1440, "desktop", "light"], [390, "phone", "dark"]] as const)(
    "lays the answer out at %ipx (%s, %s)", async (width, label, scheme) => {
      const column = await renderAnswer(width, scheme);
      const markdown = column.querySelector<HTMLElement>(".message-assistant .markdown")!;
      const frame = readyFrames()[0]!;
      // The visual sits in the text column, its content lined up with the prose.
      expect(Math.round(frame.getBoundingClientRect().width)).toBe(Math.round(markdown.getBoundingClientRect().width) + 8);
      expect(column.scrollWidth).toBeLessThanOrEqual(column.clientWidth);
      if (shotDirectory) await page.screenshot({ path: `${shotDirectory}/visual-answer-${label}-${scheme}.png`, element: column });
    },
  );

  it.skipIf(webkit)("opens the Expand dialog and the More menu", async () => {
    await renderAnswer(1440, "light");
    screen.getByRole("button", { name: "More actions for Latency by release" }).click();
    await screen.findByRole("menu");
    if (shotDirectory) await page.screenshot({ path: `${shotDirectory}/visual-more-menu-desktop-light.png`, element: document.querySelector<HTMLElement>("[data-testid='column']")! });
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    if (shotDirectory) await page.viewport(1440, 900);
    screen.getByRole("button", { name: "Expand Latency by release" }).click();
    const dialog = await screen.findByRole("dialog", { name: "Latency by release" });
    await waitForReady(2);
    const box = dialog.getBoundingClientRect();
    expect(Math.round(box.width)).toBe(1100);
    if (shotDirectory) {
      await commands.parkPointer();
      await page.screenshot({ path: `${shotDirectory}/visual-expand-desktop-light.png` });
    }
  });
});

const whole = (style: string, body: string) =>
  `<!doctype html><html lang="en"><head><style>${style}</style></head><body>${body}</body></html>`;
const report = Array.from({ length: 160 }, (_, index) =>
  `<p>Finding ${index + 1}: p95 on /search moved from 220 to 462 ms after the ranking step began running before the cache lookup.</p>`).join("");

/** Small pages written the way agents write them; each ends with `#end`. */
const SIZING: readonly (readonly [string, string])[] = [
  ["min-height: 100vh", whole("body{margin:0;min-height:100vh}", "<h1>Release notes</h1><p id=\"end\">Search is fast again.</p>")],
  ["height: 100vh; padding: 24px", whole("body{height:100vh;padding:24px}", "<p>Summary</p><p id=\"end\">The end.</p>")],
  ["two sections of 100vh", whole("section{height:100vh;display:flex;align-items:flex-end}", "<section><p>One</p></section><section><p id=\"end\">Two</p></section>")],
  ["html, body 100% with a 500px child", whole("html,body{height:100%}", "<div style=\"height:500px\">Tall</div><p id=\"end\">End</p>")],
  ["absolutely placed children only", "<div id=\"end\" style=\"position:absolute;top:24px;left:24px;width:220px;height:300px;background:var(--accent-soft)\">Box</div>"],
  ["a details opened after load", "<details id=\"more\"><summary>More</summary><div style=\"height:300px\">Data</div><p id=\"end\">End</p></details><script>setTimeout(() => { document.getElementById(\"more\").open = true; }, 600)</script>"],
  ["a nested min-height: 100vh page", "<p>Outer</p><iframe srcdoc=\"<!doctype html><style>body{margin:0;min-height:100vh}</style><p>Inner</p><p id=end>Inner end</p>\"></iframe><p id=\"end\">Outer end</p>"],
  ["a long report", `${report}<p id="end">End of report.</p>`],
];

/** Frame heights once they stop changing for a second, at least 2.5s after the pages said ready. */
async function settledHeights(count: number): Promise<number[]> {
  await waitForReady(count);
  const started = Date.now();
  let last = "";
  let steady = 0;
  for (;;) {
    await new Promise((settle) => setTimeout(settle, 250));
    const now = JSON.stringify(readyFrames().map((frame) => Math.round(frame.getBoundingClientRect().height)));
    steady = now === last ? steady + 1 : 0;
    last = now;
    if (steady >= 4 && Date.now() - started > 2_500) return JSON.parse(now) as number[];
    if (Date.now() - started > 15_000) throw new Error(`Visual heights never settled: ${now}`);
  }
}

describe("pages agents really write", () => {
  it.each(webkit ? [[374]] as const : [[816], [374]] as const)("settle at one height at %ipx, with the end of each page reachable", async (column) => {
    await page.viewport(column === 816 ? 1440 : column + 24, 1000);
    const table: string[] = [];
    // Two replies, so no more than six run at once; the long report is last.
    for (const batch of [SIZING.slice(0, 4), SIZING.slice(4)]) {
      const parts = batch.map((entry) => visualPart(idFor(SIZING.indexOf(entry)), entry[1]));
      await commands.routeReplyVisuals({ pages: Object.fromEntries(parts.map((part, index) => [part.id, batch[index]![1]])) });
      const message = reply(batch.map(([name], index) => `![${name}](reply-part:${parts[index]!.id})`).join("\n\n"), parts);
      let view = show(message);
      const first = await settledHeights(batch.length);
      // Still the same a second and a half later: nothing grows on its own.
      await new Promise((settle) => setTimeout(settle, 1_500));
      expect(readyFrames().map((frame) => Math.round(frame.getBoundingClientRect().height))).toEqual(first);
      for (const end of await commands.reachEndOfReplyVisuals()) {
        const name = batch[parts.findIndex((part) => end.url.includes(part.id))]![0];
        expect([name, end.scrollable, end.endReachable]).toEqual([name, true, true]);
        for (const inner of end.nested) expect([name, inner.scrollable, inner.endReachable]).toEqual([name, true, true]);
      }
      // A revisit, with every height remembered, settles exactly the same.
      view.unmount();
      view = show(message);
      expect(await settledHeights(batch.length)).toEqual(first);
      batch.forEach(([name], index) => table.push(`${name}: ${first[index]}px`));
      view.unmount();
    }
    console.log(`visual heights at ${column}px\n${table.join("\n")}`);
  }, 120_000);

  it("settles at the same height after Reload and a palette change", async () => {
    await page.viewport(1440, 1000);
    const [name, html] = SIZING[0]!;
    const part = visualPart(idFor(0), html);
    await commands.routeReplyVisuals({ pages: { [part.id]: html } });
    show(reply(`![${name}](reply-part:${part.id})`, [part]));
    const [first] = await settledHeights(1);
    screen.getByRole("button", { name: `More actions for ${name}` }).click();
    (await screen.findByRole("menuitem", { name: "Reload" })).click();
    await waitFor(() => expect(readyFrames()).toHaveLength(0));
    expect(await settledHeights(1)).toEqual([first]);
    document.documentElement.dataset.consoleTheme = "plum";
    await waitFor(async () => expect((await commands.replyVisualRequests()).at(-1)).toMatch(/theme=plum$/u));
    expect(await settledHeights(1)).toEqual([first]);
  }, 60_000);
});

describe("behaviour around a visual", () => {
  it("lets a chart use the full width of the Expand sheet, and stays 640px inline", async () => {
    await page.viewport(1440, 1000);
    const part = visualPart(idFor(0), trend);
    await commands.routeReplyVisuals({ pages: { [part.id]: trend } });
    show(reply(`![Latency by release](reply-part:${part.id})`, [part]));
    await waitForReady(1);
    screen.getByRole("button", { name: "Expand Latency by release" }).click();
    await waitForReady(2);
    await waitFor(async () => {
      const charts = (await commands.inspectReplyVisuals()).map((report) => [report.width, report.chartWidth] as const).sort((a, b) => a[0] - b[0]);
      expect(charts[0]![1]).toBe(640);
      // In the sheet the chart spans the page, less its y labels' column.
      expect(charts[1]![1]).toBeGreaterThan(1000);
    });
    const body = document.querySelector<HTMLElement>(".visual-dialog-body")!;
    expect(getComputedStyle(body).scrollbarGutter).toBe("stable");
    console.info(`Expand sheet scrollbar gutter: ${body.offsetWidth - body.clientWidth}px`);
    await waitFor(() => {
      const [inline, expanded] = readyFrames().map((frame) => frame.getBoundingClientRect().height).sort((a, b) => a - b);
      expect(expanded! - inline!).toBeGreaterThan(100);
    });
  });

  it("starts a new page when another file takes the same place, and keeps it for a refreshed address", async () => {
    const first = visualPart(idFor(0), headline);
    const second = visualPart(idFor(1), timeline);
    await commands.routeReplyVisuals({ pages: { [first.id]: headline, [second.id]: timeline } });
    const text = (id: string) => `![Latency summary](reply-part:${id})`;
    const view = show(reply(text(first.id), [first]));
    const [shown] = await waitForReady(1);
    const refreshed: Attachment = { ...first, contentUrl: first.contentUrl!.replace(`token=${SIGNED}`, `token=${FRESH}`) };
    view.rerender(<Harness message={reply(text(first.id), [refreshed])} />);
    await new Promise((settle) => setTimeout(settle, 300));
    expect(readyFrames()[0]).toBe(shown);
    expect(await commands.replyVisualRequests()).toHaveLength(1);
    view.rerender(<Harness message={reply(text(second.id), [second])} />);
    await waitFor(async () => expect((await commands.replyVisualRequests()).at(-1)).toContain(second.id));
    const [replaced] = await waitForReady(1);
    expect(replaced).not.toBe(shown);
  });

  it("gives a nested page set or replaced after insertion the preamble too", async () => {
    const html = [
      "<iframe id=\"later\"></iframe>",
      "<script>",
      "const frame = document.getElementById(\"later\");",
      "frame.srcdoc = \"<p class='tag good'>first</p>\";",
      "setTimeout(() => { frame.srcdoc = \"<div class='grid' style='--min:96px'><div class='stat'><b>42</b></div></div>\"; }, 300);",
      "</script>",
    ].join("\n");
    const part = visualPart(idFor(0), html);
    await commands.routeReplyVisuals({ pages: { [part.id]: html } });
    show(reply(`![Nested later](reply-part:${part.id})`, [part]));
    await waitForReady(1);
    await waitFor(async () => {
      const [outer] = await commands.inspectReplyVisuals();
      expect(outer!.nested).toHaveLength(1);
      expect(outer!.nested[0]!.preamble).toBe(true);
      // The replaced page: a stat row, sized to fit.
      expect(Math.abs(outer!.nested[0]!.frameHeight - outer!.nested[0]!.contentHeight)).toBeLessThanOrEqual(1);
      expect(outer!.nested[0]!.contentHeight).toBeGreaterThan(30);
    }, { timeout: 5_000 });
  });

  it("closes the Expand dialog on an Escape the page leaves alone, and not on one it handles", async () => {
    const plain = "<button type=\"button\">Toggle</button><p>Chart</p>";
    const handled = "<button type=\"button\">Toggle</button><script>addEventListener(\"keydown\", (event) => { if (event.key === \"Escape\") event.preventDefault(); });</script>";
    const parts = [visualPart(idFor(0), plain), visualPart(idFor(1), handled)];
    await commands.routeReplyVisuals({ pages: { [idFor(0)]: plain, [idFor(1)]: handled } });
    show(reply(`![Plain](reply-part:${idFor(0)})\n\n![Handled](reply-part:${idFor(1)})`, parts));
    await waitForReady(2);
    // Inline, an Escape inside the page changes nothing.
    await commands.pressEscapeInReplyVisual();
    await new Promise((settle) => setTimeout(settle, 200));
    expect(readyFrames()).toHaveLength(2);

    const expand = screen.getByRole("button", { name: "Expand Plain" });
    expand.click();
    await screen.findByRole("dialog", { name: "Plain" });
    await waitForReady(3);
    await commands.pressEscapeInReplyVisual();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(expand));

    screen.getByRole("button", { name: "Expand Handled" }).click();
    await screen.findByRole("dialog", { name: "Handled" });
    await waitForReady(3);
    await commands.pressEscapeInReplyVisual();
    await new Promise((settle) => setTimeout(settle, 300));
    expect(screen.getByRole("dialog", { name: "Handled" })).toBeTruthy();
  });

  it("downloads from the console's copy first, then through the agent, and says when neither works", async () => {
    const uploadId = "c3f6a7d2-1b2c-4d5e-8f90-0a1b2c3d4e5f";
    const part: Attachment = { ...visualPart(idFor(0), headline), storedUrl: `/api/v1/uploads/${uploadId}/content` };
    await commands.routeReplyVisuals({ pages: { [uploadId]: headline } });
    const realFetch = window.fetch.bind(window);
    let storedWorks = true;
    const fetches = vi.spyOn(window, "fetch").mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith(`/uploads/${uploadId}/content`)) {
        return storedWorks ? new Response(headline, { status: 200 }) : new Response("{}", { status: 404 });
      }
      return await realFetch(input, init);
    });
    const agent = vi.spyOn(api, "replyAttachmentContent").mockRejectedValue(new Error("The agent is stopped."));
    const clicks = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    show(reply(`![Headline](reply-part:${part.id})\n\nThe same page as a file is attached.`, [part]));
    await waitForReady(1);
    const download = async () => {
      screen.getByRole("button", { name: "More actions for Headline" }).click();
      (await screen.findByRole("menuitem", { name: "Download file" })).click();
    };
    await download();
    await waitFor(() => expect(clicks).toHaveBeenCalledTimes(1));
    expect(fetches.mock.calls.some(([input]) => String(input).endsWith(`/uploads/${uploadId}/content`))).toBe(true);
    expect(agent).not.toHaveBeenCalled();
    storedWorks = false;
    await download();
    const failure = await screen.findByRole("alert");
    expect(failure).toHaveTextContent("The download was interrupted");
    expect(agent).toHaveBeenCalledTimes(1);
    expect(clicks).toHaveBeenCalledTimes(1);
  });
});

describe("the real console server", () => {
  // @mono-agent/web: VITE_DIAGRAM_SERVER=1 pnpm run test:browser -- ReplyVisual
  it.skipIf(import.meta.env.VITE_DIAGRAM_SERVER !== "1" || webkit)(
    "opens a stored HTML attachment through its real /visual route, in the real shell, with the service worker in control",
    async () => {
      const uploadId = "d4e7b8c3-2c3d-4e5f-9a01-1b2c3d4e5f60";
      const conversation = thread("visual-thread", "alpha", { title: "Synthetic visual conversation" });
      const { contentUrl: _signed, ...stored } = visualPart(idFor(0), headline);
      const part: Attachment = { ...stored, storedUrl: `/api/v1/uploads/${uploadId}/content` };
      const result = await commands.checkVisualServer(
        bootstrap([agent("alpha")], [conversation], conversation.id),
        { thread: conversation, messages: [{ ...reply(`Latency first:\n\n![Latency summary](reply-part:${part.id})`, [part]), threadId: conversation.id }] },
        uploadId,
        headline,
      );
      expect(result.status).toBe(200);
      expect(result.csp).toMatch(/^sandbox allow-scripts; default-src 'none';/u);
      expect(result.connectionAllowlist).toBe("()");
      expect(result.ready).toBe(true);
      expect(result.fetchBlocked).toBe(true);
      expect(result.controlled).toBe(true);
      expect(result.readyControlled).toBe(true);
      expect(result.violations.filter((entry) => !entry.startsWith("connect-src"))).toEqual([]);
    },
    120_000,
  );
});

describe("pages that fill their frame, in screenshots", () => {
  it.skipIf(webkit)("shows a min-height: 100vh page inline and a long report at its whole height", async () => {
    if (shotDirectory) await commands.prepareCapabilityScreenshots(true);
    await page.viewport(1440, 900);
    await commands.emulateColorScheme("light");
    const filling = whole(
      "body{margin:0;min-height:100vh;display:grid;place-items:center;font:14px/1.5 var(--font-sans);color:var(--text)}"
        + ".card{padding:16px 20px;border:1px solid var(--line);border-radius:var(--radius-md);background:var(--surface)}",
      "<div class=\"card\" id=\"end\"><b>Rollback ready</b><br>Ranking step off, cache lookup first.</div>",
    );
    const parts = [visualPart(idFor(0), filling), visualPart(idFor(1), `${report}<p id="end">End of report.</p>`)];
    await commands.routeReplyVisuals({ pages: { [idFor(0)]: filling, [idFor(1)]: `${report}<p id="end">End of report.</p>` } });
    show(reply([
      "The rollback plan, as a page of its own:",
      "",
      `![Rollback plan](reply-part:${idFor(0)})`,
      "",
      "Every finding from the incident:",
      "",
      `![Incident findings](reply-part:${idFor(1)})`,
      "",
      "The cache change follows next week.",
    ].join("\n"), parts));
    const [fills, long] = await settledHeights(2);
    expect(fills).toBeLessThan(260);
    expect(long).toBeGreaterThan(4000);
    await commands.parkPointer();
    if (shotDirectory) {
      await page.screenshot({ path: `${shotDirectory}/visual-min-height-page-desktop-light.png`, element: document.querySelector<HTMLElement>(".reply-visual-figure")! });
    }
    const ends = await commands.reachEndOfReplyVisuals();
    expect(ends.every((end) => end.scrollable && end.endReachable)).toBe(true);
    // The conversation scrolls, not the page: all of it is in the frame.
    expect(ends[1]!.scrollHeight).toBeLessThanOrEqual(ends[1]!.viewport + 1);
    if (shotDirectory) {
      // As if the reader had scrolled the transcript to the bottom of the long
      // report's frame (this harness's page does not scroll by itself).
      const frame = readyFrames()[1]!;
      const column = document.querySelector<HTMLElement>("[data-testid='column']")!;
      column.style.transform = `translateY(${Math.round(window.innerHeight - 140 - frame.getBoundingClientRect().bottom)}px)`;
      await page.screenshot({ path: `${shotDirectory}/visual-long-report-end-desktop-light.png` });
      column.style.transform = "";
    }
  }, 60_000);
});

describe("pages of any height", () => {
  const nested = (html: string) => `<iframe srcdoc="${html.replaceAll("&", "&amp;").replaceAll("\"", "&quot;")}"></iframe>`;

  // One page at a time: a browser pauses a frame that is off screen, where a tall page would push the next one.
  const showAlone = async (html: string) => {
    await commands.routeReplyVisuals({ pages: { [idFor(0)]: html } });
    show(reply(`![Page](reply-part:${idFor(0)})`, [visualPart(idFor(0), html)]));
    await waitForReady(1);
  };
  const expectWhole = async (least: number) => await waitFor(async () => {
    const [end] = await commands.reachEndOfReplyVisuals();
    expect(end!.viewport).toBeGreaterThan(least);
    expect(end!.scrollHeight - end!.viewport).toBe(0);
    for (const inner of end!.nested) {
      expect(inner.viewport).toBeGreaterThan(least);
      expect(inner.scrollHeight - inner.viewport).toBe(0);
    }
  }, { timeout: 15_000, interval: 250 });
  const tall = "<div style=\"height:9000px\">Tall</div><p id=\"end\">End</p>";
  // Longer than a run of steps the frame follows, as rows or an animation are.
  const growing = "<div id=\"grow\" style=\"height:10px\"></div><p id=\"end\">End</p><script>let step = 0; const grow = () => { step += 1; "
    + "document.getElementById(\"grow\").style.height = `${10 + step * 40}px`; if (step < 140) requestAnimationFrame(grow); }; requestAnimationFrame(grow);</script>";
  const rows = (then: string) => "<div id=\"rows\"></div><details id=\"more\"><summary>More</summary><div style=\"height:600px\">Detail</div></details><p id=\"end\">End</p>"
    + "<script>let count = 0; const add = (height) => { const row = document.createElement(\"div\"); row.style.height = `${height}px`; document.getElementById(\"rows\").append(row); }; "
    + `const timer = setInterval(() => { add(30); count += 1; if (count === 40) { clearInterval(timer); setTimeout(() => { ${then} }, 900); } }, 100);</script>`;

  it.each([
    ["a tall page", tall, 9_000],
    ["a nested page", nested(tall), 9_000],
    ["a page that grows for a while", growing, 5_600],
    ["a page that adds something after a long run of growth", rows("add(700);"), 1_850],
    ["a section opened at a tap after a long run of growth", rows("dispatchEvent(new PointerEvent(\"pointerdown\")); document.getElementById(\"more\").open = true;"), 1_750],
  ])("takes the whole height of %s, with nothing left to scroll inside", async (_name, html, least) => {
    await showAlone(html);
    await expectWhole(least);
  }, 30_000);

  // One page at a time: a browser pauses a frame that is off screen.
  it.each([
    ["a late chart outside the flow", "<!doctype html><style>body{margin:0}</style><h1>Sales</h1><script>setTimeout(() => { const chart = document.createElement(\"div\"); "
      + "chart.style.cssText = \"position:absolute;top:100px;height:900px;width:50px\"; document.body.append(chart); }, 400); "
      + "setTimeout(() => { const tip = document.createElement(\"div\"); tip.style.cssText = \"position:absolute;top:0;height:9px\"; document.body.append(tip); }, 2000);</script>"],
    ["a nested page's own fade", "<!doctype html><style>body{margin:0}iframe{transition:opacity 200ms}</style><iframe srcdoc=\"<p>Preview</p>\"></iframe><script>const frame = document.querySelector(\"iframe\"); "
      + "frame.addEventListener(\"transitionend\", (event) => { if (event.propertyName !== \"opacity\") return; const next = document.createElement(\"div\"); next.style.height = \"900px\"; document.body.append(next); }); "
      + "setTimeout(() => { frame.style.opacity = \"0\"; }, 1000);</script>"],
  ])("keeps %s", async (_, html) => {
    await commands.routeReplyVisuals({ pages: { late: html } });
    show(reply("![Late](reply-part:late)", [visualPart("late", html)]));
    await waitForReady(1);
    await new Promise((settle) => setTimeout(settle, 3_500));
    expect(readyFrames()[0]!.clientHeight).toBeGreaterThan(899);
  }, 20_000);

  it("does not let a clock stretch a page that fills its frame", async () => {
    const clock = (css: string, sections: string) => `<!doctype html><style>body{margin:0}${css}</style>${sections}<script>let tick = 0; const run = () => { tick += 1; `
      + "document.getElementById(\"clock\").textContent = tick; requestAnimationFrame(run); }; run(); setTimeout(() => { const legend = document.createElement(\"p\"); "
      + "legend.textContent = \"Legend\"; document.body.append(legend); }, 400);</script>";
    const pages = [clock("body{min-height:100vh;padding:24px}", "<p id=\"clock\">0</p>"), clock("section{height:100vh}", "<section id=\"clock\">0</section><section>Two</section>")];
    await commands.routeReplyVisuals({ pages: Object.fromEntries(pages.map((html, index) => [idFor(index), html])) });
    show(reply(pages.map((_, index) => `![Clock ${index}](reply-part:${idFor(index)})`).join("\n\n"), pages.map((html, index) => visualPart(idFor(index), html))));
    await waitForReady(2);
    await new Promise((settle) => setTimeout(settle, 4_000));
    const heights = readyFrames().map((frame) => frame.clientHeight);
    expect(heights[0]).toBeLessThan(400);
    expect(heights[1]).toBeLessThan(1_600);
    await new Promise((settle) => setTimeout(settle, 1_500));
    expect(readyFrames().map((frame) => frame.clientHeight)).toEqual(heights);
  }, 20_000);

  it("all but stops following a page that answers every new frame height by growing again", async () => {
    // A chart that refits itself to its frame: at once, debounced, slowly, and overshooting then settling back.
    const refit = (next: string, height: string) => "<div id=\"chart\" style=\"height:100px\"></div><script>let timer = 0, turn = 0; const refit = () => { "
      + `clearTimeout(timer); timer = ${next}(() => { turn += 1; document.getElementById("chart").style.height = (${height}) + "px"; }, NEXT); }; addEventListener("resize", refit); refit();</script>`;
    const pages = [
      refit("requestAnimationFrame", "innerHeight + 20").replace(", NEXT", ""),
      refit("setTimeout", "innerHeight + 20").replace("NEXT", "100"),
      refit("setTimeout", "innerHeight + 20").replace("NEXT", "600"),
      refit("setTimeout", "innerHeight + (turn % 2 ? 92 : -28)").replace("NEXT", "100"),
    ];
    await commands.routeReplyVisuals({ pages: Object.fromEntries(pages.map((html, index) => [idFor(index), html])) });
    show(reply(pages.map((_, index) => `![Chart ${index}](reply-part:${idFor(index)})`).join("\n\n"), pages.map((html, index) => visualPart(idFor(index), html))));
    await waitForReady(4);
    await new Promise((settle) => setTimeout(settle, 24_000));
    const before = readyFrames().map((frame) => frame.clientHeight);
    await new Promise((settle) => setTimeout(settle, 4_000));
    // Left alone they would add over 100 px in these four seconds, and never end.
    const after = readyFrames().map((frame) => frame.clientHeight);
    expect(after.every((height, index) => height - before[index]! <= 100)).toBe(true);
    expect(Math.max(...after.slice(0, 3))).toBeLessThan(1_500);
    expect(after[3]).toBeLessThan(3_500);
  }, 45_000);
});

describe("closing review", () => {
  it("never wraps a copied nested page twice", async () => {
    const inner = "<p>Innermost</p>";
    const middle = `<p>Middle</p><iframe srcdoc="${inner.replaceAll("\"", "&quot;")}"></iframe>`;
    const html = [
      `<iframe id="first" srcdoc="${middle.replaceAll("&", "&amp;").replaceAll("\"", "&quot;")}"></iframe>`,
      "<script>setTimeout(() => document.body.append(document.getElementById(\"first\").cloneNode(true)), 400);</script>",
    ].join("\n");
    const part = visualPart(idFor(0), html);
    await commands.routeReplyVisuals({ pages: { [part.id]: html } });
    show(reply(`![Copied](reply-part:${part.id})`, [part]));
    await waitForReady(1);
    const shape = (node: VisualTree): unknown => ({ hosts: node.hosts, text: node.text, children: node.children.map(shape) });
    const expected = { hosts: 1, text: "Middle", children: [{ hosts: 1, text: "Innermost", children: [] }] };
    await waitFor(async () => {
      const [outer] = await commands.replyVisualTrees();
      expect(outer!.children.map(shape)).toEqual([expected, expected]);
    }, { timeout: 5_000 });
    // Still the same a second later: nothing keeps navigating.
    await new Promise((settle) => setTimeout(settle, 1_000));
    const [outer] = await commands.replyVisualTrees();
    expect(outer!.children.map(shape)).toEqual([expected, expected]);
  });

  it("starts a replaced nested page from the starting height", async () => {
    const tall = "<div style='height:3000px'>Tall</div>";
    const follows = "<!doctype html><style>body{margin:0;min-height:100vh}</style><p>Follows</p>";
    const short = "<p>Short</p>";
    const html = [
      "<iframe id=\"swap\"></iframe>",
      "<script>",
      "const frame = document.getElementById(\"swap\");",
      `const pages = ${JSON.stringify([tall, follows, short, short, short])};`,
      "pages.forEach((page, index) => setTimeout(() => { frame.srcdoc = page; }, index * 500));",
      "</script>",
    ].join("\n");
    const part = visualPart(idFor(0), html);
    await commands.routeReplyVisuals({ pages: { [part.id]: html } });
    show(reply(`![Swapped](reply-part:${part.id})`, [part]));
    await waitForReady(1);
    // The tall page, then the viewport-following page settles near the start, not near 3000.
    await waitFor(async () => {
      const [outer] = await commands.replyVisualTrees();
      expect(outer!.children[0]!.text).toBe("Follows");
      expect(outer!.children[0]!.height).toBeLessThan(200);
    }, { timeout: 5_000 });
    await new Promise((settle) => setTimeout(settle, 2_000));
    const [outer] = await commands.replyVisualTrees();
    expect(outer!.children[0]!.text).toBe("Short");
    expect(outer!.children[0]!.height).toBeLessThan(60);
    expect(outer!.children[0]!.hosts).toBe(1);
  });

  it("starts a page copied from another frame from the starting height, and scrolls one its own CSS holds back", async () => {
    const follows = "<!doctype html><style>body{margin:0;min-height:100vh}</style><p>Follows</p>";
    const held = "<details id=\"more\" open><summary>More</summary><div id=\"box\" style=\"height:260px\">Data</div><p id=\"end\">End</p></details>"
      + "<script>setTimeout(() => { document.getElementById(\"box\").style.height = \"600px\"; }, 2500);</script>";
    const html = [
      "<iframe id=\"a\"></iframe><iframe id=\"b\"></iframe><iframe id=\"c\" style=\"max-height:200px\"></iframe>",
      "<script>",
      "const at = (id) => document.getElementById(id);",
      `at("a").srcdoc = ${JSON.stringify(follows)}; at("b").srcdoc = "<div style='height:3000px'>Tall</div>";`,
      `at("c").srcdoc = ${JSON.stringify(held).replaceAll("</", "<\\/")};`,
      "setTimeout(() => { at(\"b\").srcdoc = at(\"a\").srcdoc; }, 1500);",
      "</script>",
    ].join("\n");
    const part = visualPart(idFor(0), html);
    await commands.routeReplyVisuals({ pages: { [part.id]: html } });
    show(reply(`![Copied](reply-part:${part.id})`, [part]));
    await waitForReady(1);
    await new Promise((settle) => setTimeout(settle, 4_000));
    const [outer] = await commands.replyVisualTrees();
    expect(outer!.children.map((child) => child.hosts)).toEqual([1, 1, 1]);
    expect(outer!.children[1]!.text).toBe("Follows");
    expect(outer!.children[1]!.height).toBeLessThan(200);
    expect(outer!.children[2]!.height).toBe(200);
    const [ends] = await commands.reachEndOfReplyVisuals();
    expect(ends!.nested[2]).toMatchObject({ scrollable: true, endReachable: true });
  }, 30_000);

  it("lets content that later reaches past the frame scroll, without growing the frame or a scrollbar on a page that fits", async () => {
    const moving = "<p>Menu</p><div id=\"end\" style=\"position:absolute;left:8px;top:20px\">Tooltip</div>"
      + "<script>setTimeout(() => { document.getElementById(\"end\").style.top = \"900px\"; }, 5000);</script>";
    const opening = "<details id=\"more\"><summary>More</summary><div style=\"height:300px\">Data</div><p id=\"end\">End</p></details>"
      + "<script>setTimeout(() => { document.getElementById(\"more\").open = true; }, 5000);</script>";
    const parts = [visualPart(idFor(0), moving), visualPart(idFor(1), opening)];
    await commands.routeReplyVisuals({ pages: { [idFor(0)]: moving, [idFor(1)]: opening } });
    show(reply(`![Moving](reply-part:${idFor(0)})\n\n![Opening](reply-part:${idFor(1)})`, parts));
    const [movingBefore, openingBefore] = await settledHeights(2);
    const widthBefore = (await commands.inspectReplyVisuals()).map((report) => report.width);
    await new Promise((settle) => setTimeout(settle, 3_000));
    const [movingAfter, openingAfter] = await settledHeights(2);
    // The moved tooltip does not grow its frame; the opened details does.
    expect(movingAfter).toBe(movingBefore);
    expect(openingAfter! - openingBefore!).toBeGreaterThan(250);
    const ends = await commands.reachEndOfReplyVisuals();
    expect(ends.every((end) => end.scrollable && end.endReachable)).toBe(true);
    const reports = await commands.inspectReplyVisuals();
    // The page that fits shows no scrollbar and kept its width.
    expect(reports.map((report) => report.width)).toEqual(widthBefore);
    const opened = reports.find((report) => report.url.includes(idFor(1)))!;
    expect(opened.overflowX).toBe(0);
  }, 30_000);
});

describe("sound and the screen", () => {
  // A bell as agents write them: a subclass, options, a quiet oscillator.
  const BELL = [
    "<button type=\"button\" id=\"ring\">Ring</button> <button type=\"button\" id=\"stop\">Stop</button>",
    "<p id=\"out\"></p>",
    "<script>",
    "class Bell extends AudioContext {}",
    "let context = null;",
    "document.getElementById(\"ring\").onclick = () => {",
    "  context = new Bell({ latencyHint: \"interactive\" });",
    "  const tone = context.createOscillator(); const gain = context.createGain();",
    "  gain.gain.value = 0.001; tone.connect(gain).connect(context.destination); tone.start(); tone.stop(context.currentTime + 0.2);",
    "  const bell = context;",
    "  bell.resume().then(() => { out.textContent = [bell instanceof Bell, bell instanceof AudioContext, bell.constructor === Bell, bell.state].join(\",\"); });",
    "};",
    "document.getElementById(\"stop\").onclick = () => { const bell = context; bell.close().then(() => { out.textContent = bell.state; }); };",
    "</script>",
  ].join("\n");
  const COUNTER = "<button type=\"button\">Count</button><p id=\"out\"></p><script>document.querySelector(\"button\").onclick = () => { out.textContent = \"Counted\"; };</script>";
  const QUIET = "play data:audio/wav;base64 loop in a tap";

  it("starts a silent element in the tap that starts a page's sound, and only where Safari's audio session is", async () => {
    await commands.recordVisualSound();
    const parts = [visualPart("sound-bell", BELL), visualPart("sound-counter", COUNTER), visualPart("plain-bell", BELL)];
    await commands.routeReplyVisuals({ pages: { "sound-bell": BELL, "sound-counter": COUNTER, "plain-bell": BELL } });
    show(reply(parts.map((part, index) => `![${["Bell", "Counter", "Plain bell"][index]}](reply-part:${part.id})`).join("\n\n"), parts));
    await waitForReady(3);
    expect((await commands.visualSound("sound-bell")).audioSession).toBe(true);
    expect((await commands.visualSound("sound-bell")).log).toEqual([]);

    await commands.tapInReplyVisual("sound-bell", "Ring");
    await waitFor(async () => expect((await commands.visualSound("sound-bell")).out).toBe("true,true,true,running"), { timeout: 5_000 });
    let bell = await commands.visualSound("sound-bell");
    // The proven order: the silent element plays, then the context is made.
    expect(bell.log.slice(0, 2)).toEqual([QUIET, "construct"]);
    expect(bell.paused).toEqual([false]);
    // No context running: it pauses. The next ring starts the same element again.
    await commands.tapInReplyVisual("sound-bell", "Stop");
    await waitFor(async () => expect((await commands.visualSound("sound-bell")).out).toBe("closed"), { timeout: 5_000 });
    await waitFor(async () => expect((await commands.visualSound("sound-bell")).paused).toEqual([true]), { timeout: 5_000 });
    await commands.tapInReplyVisual("sound-bell", "Ring");
    await waitFor(async () => expect((await commands.visualSound("sound-bell")).paused).toEqual([false]));
    bell = await commands.visualSound("sound-bell");
    expect(bell.log.filter((entry) => entry === QUIET)).toHaveLength(2);
    await commands.tapInReplyVisual("sound-bell", "Stop");
    await waitFor(async () => expect((await commands.visualSound("sound-bell")).out).toBe("closed"), { timeout: 5_000 });
    await waitFor(async () => expect((await commands.visualSound("sound-bell")).paused).toEqual([true]), { timeout: 5_000 });

    // A page without Web Audio never touches the phone's audio.
    await commands.tapInReplyVisual("sound-counter", "Count");
    await waitFor(async () => expect((await commands.visualSound("sound-counter")).out).toBe("Counted"));
    expect((await commands.visualSound("sound-counter")).log).toEqual([]);

    // Without an audio session (Chromium, Firefox) the page's AudioContext is the browser's own.
    const plain = await commands.visualSound("plain-bell");
    console.info(`Native audio session in ${server.browser}: ${plain.audioSession}`);
    if (!plain.audioSession) {
      expect(plain.nativeResume).toBe(true);
      await commands.tapInReplyVisual("plain-bell", "Ring");
      await waitFor(async () => expect((await commands.visualSound("plain-bell")).out).toBe("true,true,true,running"), { timeout: 5_000 });
      expect((await commands.visualSound("plain-bell")).log).toEqual(["construct"]);
    }
  });

  it("lets a page keep the screen on, in the answer and expanded", async () => {
    const TIMER = "<button type=\"button\">Start</button><p id=\"out\"></p><script>document.querySelector(\"button\").onclick = () => navigator.wakeLock.request(\"screen\").then((lock) => { out.textContent = lock.type; }, (error) => { out.textContent = error.message; });</script>";
    const part = visualPart("screen-awake", TIMER);
    await commands.routeReplyVisuals({ pages: { [part.id]: TIMER } });
    show(reply(`![Timer](reply-part:${part.id})`, [part]));
    await waitForReady(1);
    // Chromium's headless shell refuses the lock to every page, after the frame's policy let it ask.
    const granted = server.browser === "chromium" ? /^(?:screen|Wake Lock permission request denied)$/u : /^screen$/u;
    const keepsScreenOn = async (nth: number) => {
      await commands.tapInReplyVisual(part.id, "Start", nth);
      await waitFor(async () => expect((await commands.visualSound(part.id, nth)).out).toMatch(granted), { timeout: 5_000 });
    };
    await keepsScreenOn(0);
    screen.getByRole("button", { name: "Expand Timer" }).click();
    const frames = await waitForReady(2);
    await keepsScreenOn(1);
    for (const frame of frames) {
      expect(frame.getAttribute("allow")).toBe("screen-wake-lock *");
      // The sandbox stays exactly as it was.
      expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    }
  });
});
