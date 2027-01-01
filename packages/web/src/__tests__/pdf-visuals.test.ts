import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PDF_LIMITS, pdfConversation, pdfDrawPlan, type PdfAttachment, type PdfDrawItem } from "../pdf-model.js";
import type { PdfBrowser, PdfBrowserEvent } from "../pdf-browser.js";
import { decodePng, drawPdfPictures, PDF_DRAW_ORIGIN, PDF_SLICE_HEIGHT, quietRow, sliceCapture, visualDocument, type DrawPdfPicturesOptions } from "../pdf-visuals.js";
import type { WebMessage, WebMessagePart } from "../contracts.js";
import { stripedPng } from "./pdf-test-helpers.js";

const at = "2025-04-12T10:00:00.000Z";
const message = (parts: readonly WebMessagePart[]): WebMessage => ({
  id: "message", threadId: "thread", role: "assistant", parts, attachments: [], createdAt: at, updatedAt: at, status: "complete", seq: 0,
});
const file = (id: string, name: string, mediaType: string): WebMessagePart =>
  ({ type: "attachment", id, artifactId: id, name, mediaType, sizeBytes: 64, integrityId: "test" });
const attachment = (id: string, mediaType = "text/html"): PdfAttachment =>
  ({ key: `message:reply:${id}`, messageId: "message", threadId: "thread", id, origin: "reply", name: `${id}.html`, mediaType, sizeBytes: 64 });
const page = (id: string): PdfDrawItem => ({ key: `message:reply:${id}`, kind: "page", attachment: attachment(id) });
const diagram = (ordinal: number): PdfDrawItem => ({ key: `0:diagram:${ordinal}`, kind: "diagram", code: "flowchart LR\n  A --> B" });

describe("what the export draws", () => {
  it("plans diagrams and placed files in document order, then gathered images; gathered pages stay names", () => {
    const text = "Intro ![Chart](reply-part:chart)\n\n```mermaid\nflowchart LR\n  A --> B\n```\n\n> ![Logo](reply-part:logo)\n\n```js\nnot a diagram\n```\n\n```mermaid\npie\n  \"A\": 1\n```";
    const model = pdfConversation("Plan", at, [message([{ type: "text", text }, file("chart", "chart.html", "text/html"),
      file("logo", "logo.svg", "image/svg+xml"), file("photo", "photo.webp", "image/webp"), file("loose", "loose.html", "text/html"),
      file("still", "still.png", "image/png"), file("clip", "clip.gif", "image/gif; charset=binary")])]);
    expect(pdfDrawPlan(model).map((item) => `${item.kind} ${item.key}`)).toEqual([
      "page message:reply:chart", "diagram 0:diagram:0", "image message:reply:logo", "diagram 0:diagram:1",
      "image message:reply:photo", "image message:reply:clip",
    ]);
  });

  it("serves an HTML page exactly as the /visual route does", () => {
    const fragment = visualDocument(Buffer.from("<p>Hello</p>"), "ocean").toString("utf8");
    expect(fragment.startsWith("<!doctype html><style data-mono-visual>")).toBe(true);
    expect(fragment).toContain("data-theme=\"ocean\"");
    expect(fragment).toContain("<style data-mono-visual-kit>");
    expect(fragment.endsWith("<p>Hello</p>")).toBe(true);
    expect(visualDocument(Buffer.from("<!doctype html><p>Whole</p>"), "plum").toString("utf8")).toContain("<template data-mono-visual-kit>");
  });
});

describe("tall pages", () => {
  it("decodes the PNG filters a screenshot uses", () => {
    for (const filter of [0, 1]) {
      const decoded = decodePng(stripedPng(6, 4, (row) => row === 2, filter));
      expect(decoded).toMatchObject({ width: 6, height: 4, channels: 3 });
      expect([...decoded!.pixels.subarray(2 * 18, 2 * 18 + 6)]).toEqual([245, 245, 245, 30, 30, 30]);
    }
    expect(decodePng(Buffer.from("not a png"))).toBeUndefined();
  });

  it("cuts in the middle of the lowest quiet band, never at the band's edge", () => {
    // Device rows at 2x: text to CSS row 30, quiet 30-40, text 40-58, and a
    // quiet run of two rows at the edge, too short to count.
    const band = stripedPng(8, 120, (row) => row < 60 || (row >= 80 && row < 116));
    expect(quietRow(band, 2)).toBe(35);
    expect(quietRow(stripedPng(8, 40, () => true), 2)).toBeUndefined();
  });

  it("continues a tall page in slices no taller than a PDF page, cutting on quiet rows, and never drops a row", async () => {
    // Content every 100 CSS px, with quiet 20 px gaps between.
    const busy = (cssRow: number): boolean => cssRow % 100 < 80;
    const clips: Array<{ y: number; height: number }> = [];
    const capture = async (clip: { x: number; y: number; width: number; height: number }): Promise<Buffer> => {
      clips.push({ y: clip.y, height: clip.height });
      return stripedPng(clip.width * 2, clip.height * 2, (row) => busy(clip.y + Math.floor(row / 2)));
    };
    const slices = await sliceCapture(capture, { x: 0, y: 0, width: 10, height: 2600 }, PDF_SLICE_HEIGHT);
    expect(slices.reduce((sum, slice) => sum + slice.height, 0)).toBe(2600);
    expect(slices.every((slice) => slice.height <= PDF_SLICE_HEIGHT)).toBe(true);
    // Each cut lies in a gap (rows 80-99 of a hundred), not through content.
    let top = 0;
    for (const slice of slices.slice(0, -1)) { top += slice.height; expect(top % 100).toBeGreaterThanOrEqual(80); }
    expect(slices).toHaveLength(3);
    // A page with no quiet row at all is cut at the limit.
    const solid = await sliceCapture(async (clip) => stripedPng(clip.width * 2, clip.height * 2, () => true), { x: 0, y: 0, width: 10, height: 2000 }, PDF_SLICE_HEIGHT);
    expect(solid.map((slice) => slice.height)).toEqual([PDF_SLICE_HEIGHT, PDF_SLICE_HEIGHT, 2000 - 2 * PDF_SLICE_HEIGHT]);
  });
});

/** A browser that answers the protocol from a script, as Chrome would. */
class FakeBrowser implements PdfBrowser {
  readonly pid = 1;
  readonly profile = "/tmp/fake-profile";
  readonly calls: string[] = [];
  readonly expressions: string[] = [];
  killed = false;
  disposed = false;
  private readonly listeners: Array<(event: PdfBrowserEvent) => void> = [];
  private next = 0;
  constructor(private readonly draw: (expression: string) => Promise<unknown>) {}
  onEvent(listener: (event: PdfBrowserEvent) => void) { this.listeners.push(listener); return () => undefined; }
  emit(event: PdfBrowserEvent) { for (const listener of [...this.listeners]) listener(event); }
  kill() { this.killed = true; }
  async dispose() { this.killed = true; this.disposed = true; }
  async send<T>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    this.calls.push(method);
    if (this.killed) throw new Error("The browser exited.");
    switch (method) {
      case "Target.createTarget": return { targetId: `target-${++this.next}` } as T;
      case "Target.attachToTarget": return { sessionId: `session-${this.next}` } as T;
      case "Page.navigate":
        expect(params.url).toBe(`${PDF_DRAW_ORIGIN}/`);
        queueMicrotask(() => this.emit({ method: "Page.loadEventFired", params: {}, ...(sessionId ? { sessionId } : {}) }));
        return {} as T;
      case "Runtime.evaluate": {
        const expression = String(params.expression);
        if (expression === "typeof monoPdfExport") return { result: { value: "object" } } as T;
        this.expressions.push(expression);
        return { result: { value: await this.draw(expression) } } as T;
      }
      case "Page.captureScreenshot": {
        const clip = params.clip as { width: number; height: number };
        return { data: stripedPng(Math.round(clip.width * 2), Math.round(clip.height * 2), () => false).toString("base64") } as T;
      }
      default: return {} as T;
    }
  }
}

describe("drawing with a browser", () => {
  let staticDir: string;
  beforeEach(async () => {
    staticDir = await mkdtemp(join(tmpdir(), "pdf-visuals-site-"));
    await mkdir(join(staticDir, "assets", "diagram"), { recursive: true });
    await writeFile(join(staticDir, "index.html"), "<!doctype html><link rel=\"stylesheet\" crossorigin href=\"/assets/index-abc.css\">");
    await writeFile(join(staticDir, "assets", "diagram", "pdf-export-abc.js"), "// drawing page");
  });
  afterEach(async () => { await rm(staticDir, { recursive: true, force: true }); });
  const options = (overrides: Partial<DrawPdfPicturesOptions> = {}): DrawPdfPicturesOptions => ({
    executable: "/opt/fake/chrome", theme: "evergreen", staticDir, signal: new AbortController().signal,
    deadline: Date.now() + 60_000, bytes: 20 * 1024 * 1024, read: async () => Buffer.from("<p>A fictional page</p>"), ...overrides,
  });
  const box = { x: 0, y: 0, width: 640, height: 200, reported: 200 };

  it("names everything, and starts nothing, when no browser is installed", async () => {
    const launch = vi.fn();
    const pictures = await drawPdfPictures([page("a"), diagram(0)], options({ executable: null, launch }));
    expect(pictures).toEqual([{ key: "message:reply:a", kind: "page", failure: "no-browser" }, { key: "0:diagram:0", kind: "diagram", failure: "no-browser" }]);
    expect(launch).not.toHaveBeenCalled();
  });

  it("draws pages, diagrams and images into PNG slices, in one browser it kills afterwards", async () => {
    const browsers: FakeBrowser[] = [];
    const launch = vi.fn(async () => { const browser = new FakeBrowser(async (expression) => expression.startsWith("monoPdfExport.page") ? box
      : { x: 0, y: 0, width: 300, height: 100 }); browsers.push(browser); return browser; });
    const reads: string[] = [];
    const pictures = await drawPdfPictures([page("a"), diagram(0), { key: "message:reply:logo", kind: "image", attachment: attachment("logo", "image/svg+xml") },
      { key: "message:reply:clip", kind: "image", attachment: attachment("clip", "image/gif") }],
      options({ launch, read: async (a) => { reads.push(a.id); return Buffer.from("<svg/>"); } }));
    expect(pictures.map((p) => "slices" in p ? `${p.key} ${p.width}x${p.height} ${p.slices.length}` : p.failure)).toEqual([
      "message:reply:a 640x200 1", "0:diagram:0 300x100 1", "message:reply:logo 300x100 1", "message:reply:clip 300x100 1",
    ]);
    expect(reads).toEqual(["a", "logo", "clip"]);
    // Each file has an address of its own, so no cache can show one item's bytes for the next.
    expect(browsers[0]!.expressions.filter((expression) => expression.startsWith("monoPdfExport.image"))).toEqual([
      "monoPdfExport.image(\"/file/2\")", "monoPdfExport.image(\"/file/3\")",
    ]);
    expect(launch).toHaveBeenCalledOnce();
    expect(browsers[0]!.disposed).toBe(true);
    // Every request is intercepted, browser-wide, before any page opens.
    expect(browsers[0]!.calls.indexOf("Fetch.enable")).toBeLessThan(browsers[0]!.calls.indexOf("Target.createTarget"));
  });

  it("kills the browser when an item takes too long, names it, and draws the rest in a fresh one", async () => {
    const browsers: FakeBrowser[] = [];
    const launch = vi.fn(async () => {
      const first = browsers.length === 0;
      const browser = new FakeBrowser(async () => first ? new Promise(() => undefined) : box);
      browsers.push(browser); return browser;
    });
    const pictures = await drawPdfPictures([page("loop"), page("fine")], options({ launch, itemMs: 300 }));
    expect(pictures.map((p) => "failure" in p ? p.failure : "drawn")).toEqual(["timeout", "drawn"]);
    expect(launch).toHaveBeenCalledTimes(2);
    expect(browsers.every((browser) => browser.disposed)).toBe(true);
  });

  it("names an item that fails, keeps the browser, and stops trying when the browser will not start", async () => {
    const launch = vi.fn(async () => new FakeBrowser(async (expression) => {
      if (expression.startsWith("monoPdfExport.diagram")) throw new Error("Parse error on line 1");
      return box;
    }));
    const pictures = await drawPdfPictures([diagram(0), page("b")], options({ launch }));
    expect(pictures.map((p) => "failure" in p ? p.failure : "drawn")).toEqual(["failed", "drawn"]);
    expect(launch).toHaveBeenCalledOnce();
    const broken = vi.fn(async () => { throw new Error("No usable sandbox"); });
    const warn = vi.fn();
    const none = await drawPdfPictures([page("a"), page("b")], options({ launch: broken, logger: { warn } }));
    expect(none.map((p) => "failure" in p && p.failure)).toEqual(["failed", "failed"]);
    expect(broken).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
  });

  it("names unreadable files, files over the size limit and everything past the count, byte and time limits", async () => {
    const launch = vi.fn(async () => new FakeBrowser(async () => box));
    const many = Array.from({ length: PDF_LIMITS.drawn + 1 }, (_, index) => page(`p${index}`));
    const counted = await drawPdfPictures(many, options({ launch }));
    expect(counted.filter((p) => "failure" in p).map((p) => [p.key, "failure" in p && p.failure])).toEqual([[`message:reply:p${PDF_LIMITS.drawn}`, "limit"]]);
    const unreadable = await drawPdfPictures([page("gone")], options({ launch, read: async () => { throw new Error("missing"); } }));
    expect(unreadable).toEqual([{ key: "message:reply:gone", kind: "page", failure: "unavailable" }]);
    const huge = await drawPdfPictures([{ key: "k", kind: "page", attachment: { ...attachment("huge"), sizeBytes: PDF_LIMITS.imageBytes + 1 } }], options({ launch }));
    expect(huge).toEqual([{ key: "k", kind: "page", failure: "limit" }]);
    const tight = await drawPdfPictures([page("a")], options({ launch, bytes: 10 }));
    expect(tight).toEqual([{ key: "message:reply:a", kind: "page", failure: "limit" }]);
    const late = await drawPdfPictures([page("a")], options({ launch, deadline: Date.now() - 1 }));
    expect(late).toEqual([{ key: "message:reply:a", kind: "page", failure: "timeout" }]);
  });

  it("without a built console, names what it cannot draw", async () => {
    await rm(join(staticDir, "assets", "diagram", "pdf-export-abc.js"));
    const launch = vi.fn();
    const pictures = await drawPdfPictures([diagram(0), page("a")], options({ launch }));
    expect(pictures.map((p) => "failure" in p && p.failure)).toEqual(["failed", "failed"]);
    expect(launch).not.toHaveBeenCalled();
  });

  it("kills the browser at once on cancellation and rejects with the reason", async () => {
    const controller = new AbortController();
    let browser: FakeBrowser | undefined;
    const launch = vi.fn(async () => { browser = new FakeBrowser(() => new Promise(() => undefined)); return browser; });
    const drawing = drawPdfPictures([page("a")], options({ launch, signal: controller.signal }));
    await vi.waitFor(() => expect(browser?.calls).toContain("Runtime.evaluate"));
    controller.abort(new Error("client disconnected"));
    await expect(drawing).rejects.toThrow("client disconnected");
    expect(browser!.killed).toBe(true);
    expect(browser!.disposed).toBe(true);
  });
});
