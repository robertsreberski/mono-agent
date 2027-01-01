import {
  AssistantRuntimeProvider,
  ThreadPrimitive,
  useExternalStoreRuntime,
} from "@assistant-ui/react";
import { cleanup, render, waitFor } from "@testing-library/react";
import { commands, page } from "@vitest/browser/context";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import { resetFigureSizes } from "../figure-sizes";
import { convertWebMessage } from "../runtime";
import type { WebMessage } from "../types";
import { imageRowHeight } from "./ImageGallery";
import { clearReplyImageBlobs } from "./reply-image-cache";
import "../styles.css";
import { AssistantMessage, SystemMessage, UserMessage } from "./Messages";

declare module "@vitest/browser/context" {
  interface BrowserCommands {
    emulateColorScheme(colorScheme: "light" | "dark" | null): Promise<void>;
    prepareCapabilityScreenshots(unscaled?: boolean): Promise<void>;
    emulateReducedMotion(reducedMotion: "reduce" | "no-preference" | null): Promise<void>;
  }
}

/**
 * Screenshot evidence is opt-in: `VITE_INLINE_REPLY_SHOTS=<absolute dir>`
 * captures the reply at both widths in both schemes; CI runs the same
 * assertions without writing anything.
 */
const shotDirectory = import.meta.env.VITE_INLINE_REPLY_SHOTS as string | undefined;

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

afterEach(async () => {
  cleanup();
  clearReplyImageBlobs();
  vi.restoreAllMocks();
  window.localStorage.clear();
  resetFigureSizes();
  await commands.emulateColorScheme(null);
  await commands.emulateReducedMotion(null);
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
  context.fillStyle = accent;
  context.fillRect(Math.round(width * 0.05), Math.round(height * 0.8), Math.round(width * 0.35), Math.round(height * 0.08));
  return await new Promise<Blob>((resolve) => canvas.toBlob((blob) => resolve(blob!), "image/png"));
}

const svgDiagram = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 220" font-family="sans-serif" font-size="18">
  <rect width="640" height="220" fill="#f4f5f2"/>
  ${["Query", "Parse", "Rank v2", "Results"].map((step, index) => `
  <rect x="${20 + index * 155}" y="80" width="130" height="60" rx="10" fill="${index === 2 ? "#dcece6" : "#ffffff"}" stroke="#24725f" stroke-width="2"/>
  <text x="${85 + index * 155}" y="116" text-anchor="middle" fill="#191d1a">${step}</text>
  ${index < 3 ? `<path d="M${150 + index * 155} 110h20" stroke="#565d58" stroke-width="2"/>` : ""}`).join("")}
</svg>`;

interface Fixture {
  readonly message: WebMessage;
  readonly bodies: ReadonlyMap<string, Blob>;
}

const ids = {
  before: "6f1c2a4e-9b0d-4e5f-8a7b-1c2d3e4f5a01",
  after: "6f1c2a4e-9b0d-4e5f-8a7b-1c2d3e4f5a02",
  diagram: "6f1c2a4e-9b0d-4e5f-8a7b-1c2d3e4f5a03",
  samples: "6f1c2a4e-9b0d-4e5f-8a7b-1c2d3e4f5a04",
  panel: "6f1c2a4e-9b0d-4e5f-8a7b-1c2d3e4f5a05",
};

async function fixture(): Promise<Fixture> {
  const bodies = new Map<string, Blob>([
    [ids.before, await picture(390, 844, "Goal · before", "#a46618")],
    [ids.after, await picture(1280, 800, "Goal · after", "#24725f")],
    [ids.diagram, new Blob([svgDiagram], { type: "application/octet-stream" })],
    [ids.samples, new Blob(["release,p50,p95\n0.43,120,310\n0.44,240,620\n"], { type: "text/csv" })],
    [ids.panel, await picture(1200, 520, "Ranking panel", "#266a91")],
  ]);
  const part = (id: string, name: string, mediaType: string) => ({
    type: "attachment" as const,
    id,
    artifactId: `artifact-${id}`,
    name,
    mediaType,
    sizeBytes: bodies.get(id)!.size,
    integrityId: `sha256:${id.replaceAll("-", "").padEnd(64, "0")}`,
    contentUrl: `/api/v1/threads/thread/messages/reply/reply-attachments/${id}/content?expires=1234567890&token=${"a".repeat(43)}`,
  });
  const text = [
    "Release 0.44 doubled search latency. The cause is the new ranking step. Settings page, before and after:",
    "",
    `![Before](reply-part:${ids.before}) ![After](reply-part:${ids.after})`,
    "",
    "The request path gained one hop:",
    "",
    `![Search request path](reply-part:${ids.diagram})`,
    "",
    "Raw samples, and the tablet layout you asked about:",
    "",
    `![Latency samples](reply-part:${ids.samples})`,
    "",
    "![Tablet layout](reply-part:failed-not_found)",
    "",
    "The new ranking panel on its own:",
    "",
    `![Ranking panel](reply-part:${ids.panel})`,
  ].join("\n");
  return {
    bodies,
    message: {
      id: "reply",
      threadId: "thread",
      role: "assistant",
      createdAt: "2026-12-31T10:00:00.000Z",
      updatedAt: "2026-12-31T10:00:09.000Z",
      finishedAt: "2026-12-31T10:00:09.000Z",
      status: "complete",
      attachments: [],
      parts: [
        { type: "text", text },
        part(ids.before, "goal-before.png", "image/png"),
        part(ids.after, "goal-after.png", "image/png"),
        part(ids.diagram, "request-path.svg", "image/svg+xml"),
        part(ids.samples, "latency.csv", "text/csv"),
        part(ids.panel, "ranking-panel.png", "image/png"),
      ],
    },
  };
}

const question: WebMessage = {
  id: "question",
  threadId: "thread",
  role: "user",
  createdAt: "2026-12-31T09:59:50.000Z",
  updatedAt: "2026-12-31T09:59:50.000Z",
  status: "complete",
  attachments: [],
  parts: [{ type: "text", text: "Why did search get slower in 0.44?" }],
};

function Harness({ message }: { readonly message: WebMessage }) {
  const runtime = useExternalStoreRuntime<WebMessage>({
    messages: [question, message],
    convertMessage: (value) => convertWebMessage(value),
    onNew: async () => undefined,
  });
  return (
    <div className="message-column" data-testid="column" style={{ background: "var(--panel)", color: "var(--text)" }}>
      <AssistantRuntimeProvider runtime={runtime}>
        <ThreadPrimitive.Root>
          <ThreadPrimitive.Messages components={{ AssistantMessage, SystemMessage, UserMessage }} />
        </ThreadPrimitive.Root>
      </AssistantRuntimeProvider>
    </div>
  );
}

async function renderReply(width: number, scheme: "light" | "dark") {
  // Evidence frames need the test frame at one CSS pixel per pixel.
  if (shotDirectory) await commands.prepareCapabilityScreenshots(true);
  await page.viewport(width, 1700);
  await commands.emulateColorScheme(scheme);
  document.body.style.margin = "0";
  document.body.style.background = "var(--panel)";
  const { message, bodies } = await fixture();
  const capability = vi.spyOn(api, "replyAttachmentContent").mockImplementation(async (url) => {
    const id = /reply-attachments\/([^/]+)\/content/u.exec(url)![1]!;
    const body = bodies.get(id)!;
    const part = message.parts.find((candidate) => candidate.type === "attachment" && candidate.id === id)!;
    return new Response(body, {
      headers: {
        "content-type": id === ids.diagram ? "application/octet-stream" : body.type,
        "content-length": String(body.size),
        "x-mono-agent-integrity-id": part.type === "attachment" ? part.integrityId : "",
      },
    });
  });
  const view = render(<Harness message={message} />);
  // Every picture in place has loaded: the row, the SVG and the single one.
  await waitFor(() => {
    const images = [...document.querySelectorAll<HTMLImageElement>(".markdown img")];
    expect(images).toHaveLength(4);
    expect(images.every((image) => image.complete && image.naturalWidth > 0)).toBe(true);
    expect(document.querySelector(".is-loading")).toBeNull();
    // ...and each has its natural size, so the layout has settled.
    for (const tile of document.querySelectorAll<HTMLElement>(".markdown .image-tile")) {
      expect(tile.style.getPropertyValue("--natural-w")).not.toBe("");
    }
  }, { timeout: 10_000 });
  return { ...view, capability };
}

describe("reply files written in place, in Chromium", () => {
  it.each([[1440, 816, 260], [390, 366, 171]] as const)(
    "lays out the image row at %ipx at one common height, uncropped", async (viewport, column, expected) => {
      await renderReply(viewport, "light");
      const row = document.querySelector<HTMLElement>(".reply-block .reply-images")!;
      expect(row.clientWidth).toBe(column);
      const tiles = [...row.querySelectorAll<HTMLElement>(".image-tile")];
      const heights = tiles.map((tile) => Math.round(tile.getBoundingClientRect().height));
      // The prototype's formula over the pictures' own ratios; with these two
      // screenshots it measured 260px on desktop.
      expect(imageRowHeight(column, [390 / 844, 1280 / 800])).toBe(expected);
      expect(heights).toEqual([expected, expected]);
      for (const tile of tiles) {
        const image = tile.querySelector("img")!;
        const box = tile.getBoundingClientRect();
        // Each tile keeps its picture's own ratio, so nothing is cropped.
        expect(Math.abs((box.width - 2) / (box.height - 2) - image.naturalWidth / image.naturalHeight)).toBeLessThan(0.02);
      }
      // No sideways overflow of the answer itself.
      const markdown = document.querySelector<HTMLElement>(".message-assistant .markdown")!;
      expect(markdown.scrollWidth).toBeLessThanOrEqual(markdown.clientWidth);
    },
  );

  it("shows a lone picture at natural ratio, never upscaled, and an SVG from its own viewBox", async () => {
    await renderReply(1440, "light");
    const singles = [...document.querySelectorAll<HTMLElement>(".reply-block .image-tile.is-single")];
    expect(singles).toHaveLength(2);
    const [diagram, panel] = singles as [HTMLElement, HTMLElement];
    const box = diagram.getBoundingClientRect();
    // 640 by 220 from the viewBox; an <img> alone would report 300 by 150.
    expect(Math.abs(box.width / box.height - 640 / 220)).toBeLessThan(0.02);
    expect(box.width).toBeLessThanOrEqual(640);
    expect(diagram.querySelector("img")!.getAttribute("src")).toMatch(/^blob:/u);
    // A 1200px picture in an 816px column fills the column at its own ratio,
    // once its natural size has been read from its loaded bytes.
    await waitFor(() => expect(Math.round(panel.getBoundingClientRect().width)).toBe(816));
    const panelBox = panel.getBoundingClientRect();
    expect(Math.abs(panelBox.width / panelBox.height - 1200 / 520)).toBeLessThan(0.02);
  });

  it("asks for nothing at a local-looking or foreign address", async () => {
    const requests: string[] = [];
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) requests.push(entry.name);
    });
    observer.observe({ type: "resource", buffered: false });
    await page.viewport(1440, 900);
    const message: WebMessage = {
      id: "local", threadId: "thread", role: "assistant", status: "complete", attachments: [],
      createdAt: "2026-12-31T10:00:00.000Z", updatedAt: "2026-12-31T10:00:01.000Z",
      parts: [{ type: "text", text: "![Chart](tmp/never-fetched.png) and ![Elsewhere](reply-part:6f1c2a4e-9b0d-4e5f-8a7b-1c2d3e4f5aff)" }],
    };
    render(<Harness message={message} />);
    await waitFor(() => expect(document.querySelector(".message-assistant .markdown")).toHaveTextContent("Chart and Elsewhere"));
    await new Promise((settle) => setTimeout(settle, 300));
    observer.disconnect();
    expect(document.querySelector(".message-assistant img")).toBeNull();
    expect(requests.filter((url) => url.includes("never-fetched") || url.includes("reply-part"))).toEqual([]);
  });

  it.each([
    [1440, "desktop", "light"], [1440, "desktop", "dark"], [390, "phone", "light"], [390, "phone", "dark"],
  ] as const)("captures the reply at %ipx (%s, %s)", async (width, label, scheme) => {
    await renderReply(width, scheme);
    const reply = document.querySelector<HTMLElement>(".message-assistant")!;
    expect(reply.getBoundingClientRect().height).toBeLessThan(1700);
    expect(document.querySelector(".reply-failed")).toHaveTextContent("Couldn’t show “Tablet layout”: file not found");
    expect(document.querySelector(".reply-block section.file-row")).toHaveTextContent("Latency samples");
    if (shotDirectory) {
      await page.screenshot({
        path: `${shotDirectory}/inline-replies-${label}-${scheme}.png`,
        element: document.querySelector<HTMLElement>("[data-testid='column']")!,
      });
    }
  });

  it("lists files one after another as rows on shared rules, with nothing under a row at rest, at 320px", async () => {
    await page.viewport(320, 900);
    document.body.style.margin = "0";
    const file = (id: string, name: string, mediaType: string, sizeBytes: number) => ({
      type: "attachment" as const, id, artifactId: `artifact-${id}`, name, mediaType, sizeBytes,
      integrityId: `sha256:${id.replaceAll("-", "").padEnd(64, "0")}`,
      contentUrl: `/api/v1/threads/thread/messages/reply/reply-attachments/${id}/content?expires=1234567890&token=${"a".repeat(43)}`,
    });
    const message: WebMessage = {
      id: "files", threadId: "thread", role: "assistant", status: "complete", attachments: [],
      createdAt: "2026-12-31T10:00:00.000Z", updatedAt: "2026-12-31T10:00:01.000Z",
      parts: [
        {
          type: "text",
          text: [
            "The numbers, three ways:",
            "",
            `![Latency samples](reply-part:${ids.samples})`,
            "",
            `![Latency by region and release, with the method notes and every appendix](reply-part:${ids.panel})`,
            `![Raw samples](reply-part:${ids.diagram})`,
            "",
            "That is all of them.",
          ].join("\n"),
        },
        file(ids.samples, "latency.csv", "text/csv", 42),
        file(ids.panel, "latency-by-region-and-release-with-method-notes.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", 48_213),
        file(ids.diagram, "raw-samples.zip", "application/zip", 3_482_112),
      ],
    };
    render(<Harness message={message} />);
    await waitFor(() => expect(document.querySelectorAll(".reply-block section.file-row")).toHaveLength(3));
    const rows = [...document.querySelectorAll<HTMLElement>(".reply-block section.file-row")];
    expect(rows.map((row) => row.querySelector(".file-meta")!.textContent!.replace(/\s+/gu, " ")))
      .toEqual(["CSV · 42 B", "Spreadsheet · 48 KB", "ZIP archive · 3.5 MB"]);
    // One list: each row starts on the rule the one before ends on, in one paragraph or in two.
    for (const [index, row] of rows.entries()) {
      if (index > 0) expect(row.getBoundingClientRect().top).toBeCloseTo(rows[index - 1]!.getBoundingClientRect().bottom - 1, 0);
    }
    for (const row of rows) {
      // The status is there for a screen reader and takes no room: the row ends under its own content.
      const status = row.querySelector<HTMLElement>("[role='status']")!;
      expect(status).toBeEmptyDOMElement();
      expect(status).toHaveClass("sr-only");
      const style = getComputedStyle(row);
      const content = row.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
      const tallest = Math.max(...[".file-sheet", ".file-copy", ".file-actions"].map((part) => row.querySelector(part)!.getBoundingClientRect().height));
      expect(content).toBeCloseTo(tallest, 0);
      // No text under 11px, and nothing past the edge of a 320px screen.
      for (const line of row.querySelectorAll<HTMLElement>(".file-title, .file-meta")) expect(parseFloat(getComputedStyle(line).fontSize)).toBeGreaterThanOrEqual(11);
      expect(row.getBoundingClientRect().right).toBeLessThanOrEqual(320);
      const download = row.querySelector<HTMLElement>(".file-action")!;
      expect(download.getBoundingClientRect().right).toBeLessThanOrEqual(row.getBoundingClientRect().right);
    }
    // The long title wraps instead of pushing Download off the row.
    expect(rows[1]!.querySelector(".file-title")!.getBoundingClientRect().height).toBeGreaterThan(30);
    const markdown = document.querySelector<HTMLElement>(".message-assistant .markdown")!;
    expect(markdown.scrollWidth).toBeLessThanOrEqual(markdown.clientWidth);
  });
});

describe("streaming and repeated pictures, in Chromium", () => {
  const running = (text: string, extra: Partial<WebMessage> = {}): WebMessage => ({
    id: "streamed", threadId: "thread", role: "assistant", status: "running", attachments: [],
    createdAt: "2026-12-31T10:00:00.000Z", updatedAt: "2026-12-31T10:00:01.000Z",
    parts: [{ type: "text", text }], ...extra,
  });
  /** Every text the answer showed, frame by frame, until `stop` is called. */
  const recordFrames = () => {
    const frames: string[] = [];
    let active = true;
    const sample = () => {
      const markdown = document.querySelector(".message-assistant .markdown");
      if (markdown !== null) frames.push(markdown.textContent ?? "");
      if (active) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
    const observer = new MutationObserver(() => {
      const markdown = document.querySelector(".message-assistant .markdown");
      if (markdown !== null) frames.push(markdown.textContent ?? "");
    });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    return { frames, stop: () => { active = false; observer.disconnect(); } };
  };
  const prose = "Release 0.44 doubled search latency because the ranking step runs twice for every query. ";

  it("never shows part of a written path while the answer types itself out", async () => {
    await commands.emulateReducedMotion("no-preference");
    await page.viewport(1440, 900);
    const recording = recordFrames();
    const view = render(<Harness message={running(prose)} />);
    await new Promise((settle) => setTimeout(settle, 60));
    view.rerender(<Harness message={running(`${prose}![Latency chart](tmp/a-rather-long-file-name-for-the-latency-chart.png) and the rest.`)} />);
    await waitFor(() => expect(document.querySelector(".message-assistant .markdown")).toHaveTextContent("and the rest."), { timeout: 5_000 });
    await new Promise((settle) => setTimeout(settle, 100));
    recording.stop();
    expect(recording.frames.length).toBeGreaterThan(1);
    for (const frame of recording.frames) {
      expect(frame).not.toContain("tmp/");
      expect(frame).not.toContain("](");
      expect(frame).not.toContain("![");
    }
    expect(document.querySelector(".reply-chip.is-pending")).toHaveTextContent("Latency chart");
  });

  it("shows the whole final text when the destination changes as the answer settles", async () => {
    await commands.emulateReducedMotion("no-preference");
    await page.viewport(1440, 900);
    const written = `${prose.repeat(3)}![Tablet layout](tmp/tablet.png) and the closing words.`;
    const view = render(<Harness message={running(written)} />);
    // Settle before the next frame, while any animation would still be behind.
    view.rerender(<Harness message={{
      ...running(written.replace("tmp/tablet.png", "reply-part:failed-not_found")),
      status: "complete", finishedAt: "2026-12-31T10:00:02.000Z",
    }} />);
    await new Promise((settle) => setTimeout(settle, 500));
    const markdown = document.querySelector(".message-assistant .markdown")!;
    expect(markdown).toHaveTextContent("and the closing words.");
    expect(markdown.textContent).toContain(prose.repeat(3).trim());
    expect(document.querySelector(".reply-chip.is-failed")).toHaveTextContent("Couldn’t show “Tablet layout”: file not found");
  });

  it("lays out the same portrait picture twice at its own ratio on a cold cache", async () => {
    await page.viewport(1440, 900);
    const portrait = await picture(390, 844, "Goal · before", "#a46618");
    const id = "6f1c2a4e-9b0d-4e5f-8a7b-1c2d3e4f5a11";
    const integrityId = `sha256:${"b".repeat(64)}`;
    vi.spyOn(api, "replyAttachmentContent").mockImplementation(async () => new Response(portrait, {
      headers: { "content-type": "image/png", "content-length": String(portrait.size), "x-mono-agent-integrity-id": integrityId },
    }));
    render(<Harness message={{
      ...running(`![First](reply-part:${id}) ![Again](reply-part:${id})`),
      status: "complete", finishedAt: "2026-12-31T10:00:02.000Z",
      parts: [
        { type: "text", text: `![First](reply-part:${id}) ![Again](reply-part:${id})` },
        {
          type: "attachment", id, artifactId: `artifact-${id}`, name: "goal.png", mediaType: "image/png",
          sizeBytes: portrait.size, integrityId,
          contentUrl: `/api/v1/threads/thread/messages/streamed/reply-attachments/${id}/content?expires=1234567890&token=${"a".repeat(43)}`,
        },
      ],
    }} />);
    const row = document.querySelector<HTMLElement>(".reply-block .reply-images")!;
    const expected = imageRowHeight(row.clientWidth, [390 / 844, 390 / 844])!;
    await waitFor(() => {
      const tiles = [...row.querySelectorAll<HTMLElement>(".image-tile")];
      expect(tiles).toHaveLength(2);
      for (const tile of tiles) {
        const box = tile.getBoundingClientRect();
        expect(Math.round(box.height)).toBe(expected);
        expect(Math.abs((box.width - 2) / (box.height - 2) - 390 / 844)).toBeLessThan(0.02);
      }
    }, { timeout: 5_000 });
  });
});
