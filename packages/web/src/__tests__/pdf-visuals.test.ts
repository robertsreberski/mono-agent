import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PDF_LIMITS, pdfConversation, pdfDrawPlan, type PdfAttachment, type PdfDrawItem } from "../pdf-model.js";
import type { PdfBrowser, PdfBrowserEvent } from "../pdf-browser.js";
import { captureStrips, drawPdfPictures, PDF_DRAW_ORIGIN, PDF_STRIP_OVERLAP, quietRows, quietRuns, visualDocument, type DrawPdfPicturesOptions } from "../pdf-visuals.js";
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
  it("refuses text nested deeper than the renderer takes", () => {
    const model = pdfConversation("Deep", at, [message([{ type: "text", text: `${">".repeat(PDF_LIMITS.depth + 2)} mermaid` }])]);
    expect(() => pdfDrawPlan(model)).toThrow(expect.objectContaining({ code: "pdf_too_large" }));
  });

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
  it("finds the quiet rows of a screenshot through the PNG filters it uses", () => {
    for (const filter of [0, 1]) {
      // Device rows at 2x: CSS row 1 has content in its second device row only.
      expect([...quietRows(stripedPng(6, 8, (row) => row === 3, filter), 2)!]).toEqual([1, 0, 1, 1]);
    }
    expect(quietRows(Buffer.from("not a png"), 2)).toBeUndefined();
    expect(quietRuns(Uint8Array.from([1, 1, 1, 1, 0, 1, 1, 0, 1, 1, 1, 1, 1]))).toEqual([[0, 4], [8, 13]]);
  });

  it("captures a tall page in overlapping strips and keeps the quiet runs of the whole page", async () => {
    // Content every 100 CSS px, with quiet 20 px gaps between.
    const busy = (cssRow: number): boolean => cssRow % 100 < 80;
    const clips: Array<{ y: number; height: number }> = [];
    const capture = async (clip: { x: number; y: number; width: number; height: number }): Promise<Buffer> => {
      clips.push({ y: clip.y, height: clip.height });
      return stripedPng(clip.width * 2, clip.height * 2, (row) => busy(clip.y + Math.floor(row / 2)));
    };
    const { strips, quiet } = await captureStrips(capture, { x: 0, y: 0, width: 10, height: 2_550 }, 1_000);
    expect(strips.map((strip) => [strip.top, strip.height])).toEqual([[0, 1_000 + PDF_STRIP_OVERLAP], [1_000, 1_000 + PDF_STRIP_OVERLAP], [2_000, 550]]);
    expect(clips.map((clip) => clip.y)).toEqual([0, 1_000, 2_000]);
    // One run per gap, across strip joins too; the last gap (2,480-2,500) included.
    expect(quiet).toHaveLength(25);
    expect(quiet[9]).toEqual([980, 1_000]);
    expect(quiet.every(([start, end]) => start % 100 === 80 && end - start === 20)).toBe(true);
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
  /** `busy` marks the page's CSS rows that are not one colour; every row is quiet by default. */
  constructor(private readonly draw: (expression: string) => Promise<unknown>, private readonly busy: (cssRow: number) => boolean = () => false) {}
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
        const clip = params.clip as { y: number; width: number; height: number };
        return { data: stripedPng(Math.round(clip.width * 2), Math.round(clip.height * 2), (row) => this.busy(clip.y + Math.floor(row / 2))).toString("base64") } as T;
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

  it("draws pages, diagrams and images into PNG strips, in one browser it kills afterwards", async () => {
    const browsers: FakeBrowser[] = [];
    const launch = vi.fn(async () => { const browser = new FakeBrowser(async (expression) => expression.startsWith("monoPdfExport.page") ? box
      : { x: 0, y: 0, width: 300, height: 100 }); browsers.push(browser); return browser; });
    const reads: string[] = [];
    const pictures = await drawPdfPictures([page("a"), diagram(0), { key: "message:reply:logo", kind: "image", attachment: attachment("logo", "image/svg+xml") },
      { key: "message:reply:clip", kind: "image", attachment: attachment("clip", "image/gif") }],
      options({ launch, read: async (a) => { reads.push(a.id); return Buffer.from("<svg/>"); } }));
    expect(pictures.map((p) => "strips" in p ? `${p.key} ${p.width}x${p.height} ${p.strips.length}` : p.failure)).toEqual([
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

  it("takes a page to its full height up to 16,000 px, ends a longer one on a quiet row, and still draws what follows", async () => {
    // Content rows with a quiet 20 px gap every 100 px.
    const busy = (row: number): boolean => row % 100 < 80;
    const heights = [9_000, 20_000];
    const browsers: FakeBrowser[] = [];
    const launch = vi.fn(async () => { const browser = new FakeBrowser(async (expression) => {
      if (!expression.startsWith("monoPdfExport.page")) return { x: 0, y: 0, width: 300, height: 100 };
      // The drawing page grows its frame to the page's height, at most 16,000 px, and says what the page reported.
      const reported = heights.shift()!;
      return { x: 0, y: 0, width: 640, height: Math.min(PDF_LIMITS.pageHeight, reported), reported };
    }, busy); browsers.push(browser); return browser; });
    const pictures = await drawPdfPictures([page("tall"), page("taller"), diagram(0)], options({ launch }));
    const [tall, taller, drawn] = pictures;
    // Past the console's 4,000 px guard, all of it: strips of 3,000 px reaching 2 px into the next.
    expect(tall).toMatchObject({ width: 640, height: 9_000 });
    expect(tall && "strips" in tall && tall.strips.map((strip) => [strip.top, strip.height])).toEqual([
      [0, 3_002], [3_000, 3_002], [6_000, 3_000]]);
    expect(tall && "cut" in tall).toBe(false);
    expect(tall && "quiet" in tall && tall.quiet).toHaveLength(90);
    // Past 16,000 px it is marked cut and ends on the last quiet row, not through a line.
    expect(taller).toMatchObject({ height: 15_981, cut: true });
    expect(taller && "quiet" in taller && taller.quiet!.every(([start]) => start < 15_981)).toBe(true);
    // Both fit the export's pixel limit, and the diagram after them is drawn.
    expect(drawn).toMatchObject({ key: "0:diagram:0", width: 300 });
    // A page waits 500 ms for quiet and at most 3 s for one that keeps changing.
    expect(browsers[0]!.expressions.filter((expression) => expression.startsWith("monoPdfExport.page")))
      .toEqual([`monoPdfExport.page("/visual/0", 500, ${PDF_LIMITS.drawQuietMs})`, `monoPdfExport.page("/visual/1", 500, ${PDF_LIMITS.drawQuietMs})`]);
    expect(PDF_LIMITS.drawQuietMs).toBe(3_000);
    // The pixel limits: one strip in one PNG, and one 16,000 px page beside ten of 4,000 px.
    expect(1_280 * 2 * (PDF_LIMITS.stripHeight + PDF_STRIP_OVERLAP)).toBeLessThanOrEqual(PDF_LIMITS.drawnImagePixels);
    expect(1_280 * 2 * (PDF_LIMITS.pageHeight + 10 * 4_000)).toBeLessThan(PDF_LIMITS.drawnPixels);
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

  it("does not charge a slow browser start to the item that waits for it", async () => {
    const launch = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return new FakeBrowser(async () => box);
    });
    const pictures = await drawPdfPictures([page("a"), page("b")], options({ launch, itemMs: 200 }));
    expect(pictures.map((p) => "failure" in p ? p.failure : "drawn")).toEqual(["drawn", "drawn"]);
  });

  it("gives a file that never arrives its share of time, not the export's", async () => {
    const launch = vi.fn(async () => new FakeBrowser(async () => box));
    const read = (a: PdfAttachment, signal: AbortSignal): Promise<Buffer> => a.id === "stalled"
      ? new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
      : Promise.resolve(Buffer.from("<p>A fictional page</p>"));
    const pictures = await drawPdfPictures([page("stalled"), page("fine")], options({ launch, read, itemMs: 200 }));
    expect(pictures.map((p) => "failure" in p ? p.failure : "drawn")).toEqual(["unavailable", "drawn"]);
  });

  it("stops capturing a tall page once it is over the byte budget", async () => {
    let browser: FakeBrowser | undefined;
    const launch = vi.fn(async () => browser = new FakeBrowser(async () => ({ ...box, height: 16_000, reported: 16_000 })));
    const pictures = await drawPdfPictures([page("heavy")], options({ launch, bytes: 10 }));
    expect(pictures).toEqual([{ key: "message:reply:heavy", kind: "page", failure: "limit" }]);
    expect(browser!.calls.filter((call) => call === "Page.captureScreenshot")).toHaveLength(1);
  });

  it("does not return from a cancellation before a browser still starting is cleaned up", async () => {
    const controller = new AbortController();
    let cleaned = false;
    const launch = vi.fn((_path: string, { signal }: { signal: AbortSignal }) => new Promise<PdfBrowser>((_resolve, reject) => {
      signal.addEventListener("abort", () => setTimeout(() => { cleaned = true; reject(signal.reason as Error); }, 100), { once: true });
    }));
    const drawing = drawPdfPictures([page("a")], options({ launch, signal: controller.signal }));
    await vi.waitFor(() => expect(launch).toHaveBeenCalled());
    controller.abort(new Error("service stopping"));
    await expect(drawing).rejects.toThrow("service stopping");
    expect(cleaned).toBe(true);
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
