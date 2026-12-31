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
import type { MessagePart, WebMessage } from "../types";
import { liveVisualCount } from "../visual-instances";
import { clearReplyImageBlobs } from "./reply-image-cache";
import { ReplyAccessProvider } from "./reply-access";
import "../styles.css";
import { AssistantMessage, SystemMessage, UserMessage } from "./Messages";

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
    }): Promise<void>;
    replyVisualRequests(): Promise<string[]>;
    inspectReplyVisuals(): Promise<VisualFrameReport[]>;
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
      expect(document.querySelectorAll(".reply-visual-pending.is-quiet")).toHaveLength(1);
    }, { timeout: 10_000 });
    const quiet = document.querySelector<HTMLElement>(".reply-visual-pending.is-quiet")!;
    expect(quiet.getBoundingClientRect().height).toBeGreaterThan(20);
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
