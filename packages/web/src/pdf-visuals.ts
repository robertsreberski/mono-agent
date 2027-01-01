import { readdir, readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { inflateSync } from "node:zlib";
import type { WebTheme } from "./appearance-contract.js";
import { PDF_LIMITS, type PdfAttachment, type PdfDrawFailure, type PdfDrawItem, type PdfPicture, type PdfPictureStrip, type PdfQuietRun } from "./pdf-model.js";
import { launchPdfBrowser, type PdfBrowser } from "./pdf-browser.js";
import { isWholeDocument, replyVisualHeaders, replyVisualPreamble, VISUAL_SNIFF_BYTES } from "./reply-visual-kit.js";

/**
 * Draws what the PDF export cannot lay out as text -- HTML pages, Mermaid
 * diagrams, SVG, WebP and GIF -- as PNGs, in a headless browser, the way the
 * console first shows them in its light scheme.
 *
 * The browser sees one made-up origin and nothing else. Every request any of
 * its pages makes is intercepted: the drawing page and the console's own
 * built assets (for Mermaid and its theme) go to the top frame only, each HTML
 * page is served as the `/visual` route serves it -- the same preamble and the
 * same headers -- into a sandboxed frame, and everything else fails. An item
 * that takes longer than its share of the time kills the browser; the next one
 * starts a fresh browser.
 */

/** The made-up origin every page is served from: `.invalid` never resolves, and HTTPS makes it a secure context, as the console is. */
export const PDF_DRAW_ORIGIN = "https://pdf-export.invalid";
/** Device pixels per CSS px: sharp on A4 at the column's width. */
export const PDF_DRAW_SCALE = 2;
/** CSS px a strip reaches into the next one, which is drawn over it: no seam shows. */
export const PDF_STRIP_OVERLAP = 2;
/** How long a page may settle after its load, and after its last change of height. */
const SETTLE_MS = 500;

interface Box { readonly x: number; readonly y: number; readonly width: number; readonly height: number }

export interface DrawPdfPicturesOptions {
  /** The installed browser, or null when there is none. */
  readonly executable: string | null;
  readonly theme: WebTheme;
  /** The built console (`webapp/dist`), whose Mermaid renderer and styles draw diagrams. */
  readonly staticDir: string;
  readonly signal: AbortSignal;
  /** When drawing must stop, in epoch ms; what is left is named. */
  readonly deadline: number;
  /** PNG bytes left in the export's image budget. */
  readonly bytes: number;
  /** The stored copy first, the agent only without one. */
  readonly read: (attachment: PdfAttachment, signal: AbortSignal) => Promise<Buffer>;
  /** Test seams: the browser's start, and each item's share of time (`PDF_LIMITS.drawItemMs`). */
  readonly launch?: typeof launchPdfBrowser;
  readonly itemMs?: number;
  readonly now?: () => number;
  readonly logger?: { warn?(message: string, metadata?: Readonly<Record<string, unknown>>): void };
}

class ItemTimeout extends Error {}
class OverBudget extends Error {}

/** Each item in order, into a picture or a named failure. Never throws except for `signal`. */
export async function drawPdfPictures(items: readonly PdfDrawItem[], options: DrawPdfPicturesOptions): Promise<PdfPicture[]> {
  const now = options.now ?? Date.now;
  const launch = options.launch ?? launchPdfBrowser;
  const itemMs = options.itemMs ?? PDF_LIMITS.drawItemMs;
  const pictures: PdfPicture[] = [];
  let bytes = options.bytes;
  let pixels = PDF_LIMITS.drawnPixels;
  let browser: PdfBrowser | undefined;
  let launching: Promise<void> | undefined;
  let tops = new Set<string>();
  let tool: Tab | undefined;
  let broken = false;
  let site: Site | null | undefined;
  const files = new Map<string, { readonly type: string; readonly body: Buffer; readonly headers?: Readonly<Record<string, string>> }>();
  const stop = (): void => browser?.kill();
  options.signal.addEventListener("abort", stop, { once: true });
  const failed = (item: PdfDrawItem, failure: PdfDrawFailure): void => { pictures.push({ key: item.key, kind: item.kind, failure }); };
  const close = async (): Promise<void> => {
    // A start under way ends first: cancelled, it kills what it started and removes the profile.
    await launching?.catch(() => undefined);
    const current = browser;
    browser = undefined; tool = undefined;
    await current?.dispose();
  };
  try {
    for (const [index, item] of items.entries()) {
      options.signal.throwIfAborted();
      if (options.executable === null) { failed(item, "no-browser"); continue; }
      if (index >= PDF_LIMITS.drawn || bytes <= 0 || pixels <= 0) { failed(item, "limit"); continue; }
      if (broken) { failed(item, "failed"); continue; }
      const left = options.deadline - now();
      if (left <= 0) { failed(item, "timeout"); continue; }
      let source: Buffer | undefined;
      if (item.kind !== "diagram") {
        if (item.attachment.sizeBytes <= 0 || item.attachment.sizeBytes > PDF_LIMITS.imageBytes) { failed(item, "limit"); continue; }
        // An agent that stalls costs this item, not the export.
        const reading = AbortSignal.any([options.signal, AbortSignal.timeout(Math.min(itemMs, left))]);
        try { source = await options.read(item.attachment, reading); } catch {
          options.signal.throwIfAborted();
          failed(item, "unavailable"); continue;
        }
      }
      site ??= await loadSite(options.staticDir, options.theme);
      if (site === null) { broken = true; failed(item, "failed"); continue; }
      const itemController = new AbortController();
      const signal = AbortSignal.any([options.signal, itemController.signal]);
      let timer: NodeJS.Timeout | undefined;
      let cancel: (() => void) | undefined;
      // The item's share of time, or the export's cancellation, whichever comes first.
      const limit = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => { itemController.abort(new ItemTimeout()); reject(new ItemTimeout()); }, Math.max(0, Math.min(itemMs, options.deadline - now())));
        cancel = () => reject(options.signal.reason);
        options.signal.addEventListener("abort", cancel, { once: true });
      });
      try {
        const work = (async () => {
          if (browser === undefined) {
            try {
              launching = launch(options.executable!, { signal, timeoutMs: PDF_LIMITS.drawLaunchMs }).then((started) => { browser = started; });
              await launching;
            } catch (error) {
              if (options.signal.aborted || error instanceof ItemTimeout || itemController.signal.aborted) throw error;
              broken = true;
              options.logger?.warn?.("PDF export could not start the browser.", { error: error instanceof Error ? error.message : String(error) });
              return undefined;
            }
            if (signal.aborted) browser!.kill();
            tops = await serve(browser!, site!, files);
          }
          const active = browser!;
          files.clear();
          if (item.kind === "page") {
            // A path of its own per item: no cache can hand one item's bytes to the next.
            const path = `/visual/${index}`;
            files.set(path, { type: "text/html; charset=utf-8", body: visualDocument(source!, options.theme), headers: replyVisualHeaders([]) });
            const tab = await openTab(active, tops);
            try {
              const box = await tab.evaluate<Box & { readonly reported: number }>(`monoPdfExport.page(${JSON.stringify(path)}, ${SETTLE_MS}, ${PDF_LIMITS.drawQuietMs})`);
              const cut = box.reported > PDF_LIMITS.pageHeight;
              let height = Math.max(1, Math.min(PDF_LIMITS.pageHeight, Math.round(box.height)));
              await tab.viewport(Math.ceil(box.y + height));
              let taken = 0;
              const { strips, quiet } = await captureStrips(async (clip) => {
                const strip = await tab.capture(clip);
                // Over the budget: stop here rather than keep and read the rest.
                taken += strip.byteLength;
                if (taken > bytes) throw new OverBudget();
                return strip;
              }, { ...box, height });
              const last = quiet.at(-1);
              // Past the limit, end on a quiet row rather than through a line.
              if (cut && last !== undefined && last[0] > height - 600) height = Math.min(height, last[0] + 1);
              return { width: Math.round(box.width), height, strips, quiet: quiet.filter(([start]) => start < height), cut };
            } finally { await tab.close(); }
          }
          tool ??= await openTab(active, tops);
          const box = item.kind === "diagram"
            ? await tool.evaluate<Box>(`monoPdfExport.diagram(${JSON.stringify(item.code)})`)
            : (files.set(`/file/${index}`, { type: item.attachment.mediaType.split(";", 1)[0]!.trim().toLowerCase(), body: source! }),
              await tool.evaluate<Box>(`monoPdfExport.image(${JSON.stringify(`/file/${index}`)})`));
          await tool.viewport(box.y + box.height);
          return { width: Math.round(box.width), height: Math.round(box.height), strips: [{ bytes: await tool.capture(box), top: 0, height: Math.round(box.height) }] };
        })();
        // A page that outlives its limit fails with its browser; nothing waits for it.
        work.catch(() => undefined);
        const drawn = await Promise.race([work, limit]);
        if (drawn === undefined) { failed(item, "failed"); continue; }
        const size = drawn.strips.reduce((sum, strip) => sum + strip.bytes.byteLength, 0);
        const area = drawn.strips.reduce((sum, strip) => sum + pngPixels(strip.bytes), 0);
        if (size > bytes || area > pixels) { failed(item, "limit"); continue; }
        bytes -= size; pixels -= area;
        pictures.push({ key: item.key, kind: item.kind, width: drawn.width, height: drawn.height, strips: drawn.strips,
          ...("quiet" in drawn ? { quiet: drawn.quiet } : {}), ...("cut" in drawn && drawn.cut ? { cut: true } : {}) });
      } catch (error) {
        options.signal.throwIfAborted();
        // A page that never finishes takes its browser with it; the next item starts a fresh one.
        if (error instanceof ItemTimeout) { await close(); failed(item, "timeout"); continue; }
        if (error instanceof OverBudget) { failed(item, "limit"); continue; }
        if (browser !== undefined && !await alive(browser)) await close();
        failed(item, "failed");
      } finally {
        clearTimeout(timer);
        if (cancel) options.signal.removeEventListener("abort", cancel);
        files.clear();
      }
    }
    return pictures;
  } finally {
    options.signal.removeEventListener("abort", stop);
    await close();
  }
}

/** The built console's pieces the drawing page needs, or null when it is not built. */
interface Site { readonly root: string; readonly page: string }

async function loadSite(staticDir: string, theme: WebTheme): Promise<Site | null> {
  try {
    const root = resolve(staticDir);
    const shell = await readFile(resolve(root, "index.html"), "utf8");
    const styles = [...shell.matchAll(/<link\b[^>]*\brel="stylesheet"[^>]*>/gu)]
      .map((tag) => /\bhref="(\/assets\/[\w./-]+\.css)"/u.exec(tag[0])?.[1]).filter((href): href is string => href !== undefined);
    const entry = (await readdir(resolve(root, "assets", "diagram"))).find((name) => /^pdf-export-[\w-]+\.js$/u.test(name));
    if (entry === undefined) return null;
    const page = "<!doctype html><html lang=\"en\" data-console-theme=\"" + theme + "\"><head><meta charset=\"utf-8\">"
      + styles.map((href) => `<link rel="stylesheet" href="${href}">`).join("")
      // White paper: behind a transparent page, and as the diagram renderer's panel.
      + "<style>:root{--panel:#ffffff!important}html,body{height:auto!important;min-height:0!important;margin:0!important;"
      + "padding:0!important;overflow:visible!important;display:block!important;background:#ffffff!important}</style>"
      + `<script type="module" src="/assets/diagram/${entry}"></script></head><body></body></html>`;
    return { root, page };
  } catch { return null; }
}

/** The `/visual` route's document: its preamble in the console's theme, then the file unchanged. */
export function visualDocument(source: Buffer, theme: WebTheme): Buffer {
  const preamble = replyVisualPreamble(theme, isWholeDocument(source.subarray(0, VISUAL_SNIFF_BYTES).toString("utf8")));
  return Buffer.concat([Buffer.from(preamble, "utf8"), source]);
}

const PAGE_POLICY = "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; "
  + "font-src 'self' data:; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const ASSET_TYPES: Readonly<Record<string, string>> = {
  ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".json": "application/json", ".wasm": "application/wasm",
};

/**
 * Answers every request the browser makes. Top frames get the drawing page,
 * the console's assets and the current image; a frame gets only the current
 * page; all else fails without touching the network.
 */
async function serve(browser: PdfBrowser, site: Site, files: ReadonlyMap<string, { readonly type: string; readonly body: Buffer; readonly headers?: Readonly<Record<string, string>> }>): Promise<Set<string>> {
  /** The tabs' main frames, whose ids are their target ids. */
  const tops = new Set<string>();
  const assets = new Map<string, Buffer | null>();
  browser.onEvent((event) => {
    if (event.method !== "Fetch.requestPaused") return;
    const params = event.params as { requestId: string; request: { url: string; method: string }; frameId?: string };
    void (async () => {
      const answer = async (): Promise<{ status: number; type: string; body: Buffer; headers?: Readonly<Record<string, string>> } | undefined> => {
        let url: URL;
        try { url = new URL(params.request.url); } catch { return undefined; }
        if (url.origin !== PDF_DRAW_ORIGIN || params.request.method !== "GET") return undefined;
        const top = params.frameId !== undefined && tops.has(params.frameId);
        if (!top) {
          const file = url.pathname.startsWith("/visual/") ? files.get(url.pathname) : undefined;
          return file && { status: 200, type: file.type, body: file.body, ...(file.headers ? { headers: file.headers } : {}) };
        }
        if (url.pathname === "/") {
          return { status: 200, type: "text/html; charset=utf-8", body: Buffer.from(site.page, "utf8"), headers: {
            "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": PAGE_POLICY, "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" } };
        }
        if (url.pathname.startsWith("/file/")) {
          const file = files.get(url.pathname);
          return file && { status: 200, type: file.type, body: file.body };
        }
        if (!url.pathname.startsWith("/assets/")) return undefined;
        let path: string;
        try { path = resolve(site.root, `.${decodeURIComponent(url.pathname)}`); } catch { return undefined; }
        if (!path.startsWith(resolve(site.root, "assets") + sep)) return undefined;
        if (!assets.has(path)) {
          try { assets.set(path, (await stat(path)).isFile() ? await readFile(path) : null); } catch { assets.set(path, null); }
        }
        const body = assets.get(path);
        return body ? { status: 200, type: ASSET_TYPES[extname(path)] ?? "application/octet-stream", body } : undefined;
      };
      const response = await answer().catch(() => undefined);
      if (response === undefined) {
        await browser.send("Fetch.failRequest", { requestId: params.requestId, errorReason: "BlockedByClient" }).catch(() => undefined);
        return;
      }
      // A page gets exactly the `/visual` route's headers; everything else these defaults.
      const headers = response.headers ?? { "Content-Type": response.type, "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" };
      await browser.send("Fetch.fulfillRequest", {
        requestId: params.requestId, responseCode: response.status,
        responseHeaders: Object.entries(headers).map(([name, value]) => ({ name, value })),
        body: response.body.toString("base64"),
      }).catch(() => undefined);
    })();
  });
  // Browser-wide: every target, frame and worker, before any page exists.
  await browser.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  return tops;
}

interface Tab {
  evaluate<T>(expression: string): Promise<T>;
  viewport(height: number): Promise<void>;
  capture(clip: Box): Promise<Buffer>;
  close(): Promise<void>;
}

/** A fresh tab on the drawing page: 640 CSS px wide at 2x, light, reduced motion. */
async function openTab(browser: PdfBrowser, tops: Set<string>): Promise<Tab> {
  const { targetId } = await browser.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
  tops.add(targetId);
  const { sessionId } = await browser.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
  const send = <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => browser.send<T>(method, params, sessionId);
  // The scale is the browser's own (`--force-device-scale-factor`), so a
  // page's frame, in its own process, is laid out at the same 640 CSS px.
  const viewport = (height: number): Promise<void> => send("Emulation.setDeviceMetricsOverride", {
    width: PDF_LIMITS.drawWidth, height: Math.max(1, Math.ceil(height)), deviceScaleFactor: 0, mobile: false,
  }).then(() => undefined);
  await viewport(800);
  // Light and reduced motion in the tab and in every frame it opens, each
  // of which may run in its own process and is held until it has them.
  const media = { media: "screen", features: [
    { name: "prefers-color-scheme", value: "light" }, { name: "prefers-reduced-motion", value: "reduce" },
  ] };
  const sessions = new Set([sessionId]);
  const unframe = browser.onEvent((event) => {
    if (event.method !== "Target.attachedToTarget" || event.sessionId === undefined || !sessions.has(event.sessionId)) return;
    const child = (event.params as { sessionId: string }).sessionId;
    sessions.add(child);
    void (async () => {
      await browser.send("Emulation.setEmulatedMedia", media, child).catch(() => undefined);
      await browser.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, child).catch(() => undefined);
      await browser.send("Runtime.runIfWaitingForDebugger", {}, child).catch(() => undefined);
    })();
  });
  await send("Emulation.setEmulatedMedia", media);
  await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  await send("Page.enable");
  let resolveLoad: () => void = () => undefined;
  const loaded = new Promise<void>((resolve) => { resolveLoad = resolve; });
  const unsubscribe = browser.onEvent((event) => { if (event.sessionId === sessionId && event.method === "Page.loadEventFired") resolveLoad(); });
  const navigation = await send<{ errorText?: string }>("Page.navigate", { url: `${PDF_DRAW_ORIGIN}/` });
  if (navigation.errorText) throw new Error(navigation.errorText);
  await loaded;
  unsubscribe();
  const evaluate = async <T>(expression: string): Promise<T> => {
    const result = await send<{ result?: { value?: unknown }; exceptionDetails?: { text?: string } }>("Runtime.evaluate", {
      expression, awaitPromise: true, returnByValue: true,
    });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text ?? "Drawing failed.");
    return result.result?.value as T;
  };
  if (await evaluate<string>("typeof monoPdfExport") !== "object") throw new Error("The drawing page did not start.");
  return {
    evaluate,
    viewport,
    async capture(clip) {
      const { data } = await send<{ data: string }>("Page.captureScreenshot", {
        format: "png", fromSurface: true, captureBeyondViewport: false,
        clip: { x: clip.x, y: clip.y, width: clip.width, height: clip.height, scale: 1 },
      });
      return Buffer.from(data, "base64");
    },
    async close() {
      tops.delete(targetId);
      unframe();
      await browser.send("Target.closeTarget", { targetId }).catch(() => undefined);
    },
  };
}

async function alive(browser: PdfBrowser): Promise<boolean> {
  return Promise.race([
    browser.send("Browser.getVersion").then(() => true, () => false),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_000).unref()),
  ]);
}

const pngPixels = (bytes: Uint8Array): number => {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return b.length >= 24 ? b.readUInt32BE(16) * b.readUInt32BE(20) : 0;
};

/**
 * A tall box as PNG strips of `PDF_LIMITS.stripHeight` CSS px, each reaching
 * `PDF_STRIP_OVERLAP` into the next, and the quiet runs of the whole box,
 * where the PDF may break it.
 */
export async function captureStrips(capture: (clip: Box) => Promise<Buffer>, box: Box, stripHeight: number = PDF_LIMITS.stripHeight): Promise<{
  strips: PdfPictureStrip[]; quiet: PdfQuietRun[];
}> {
  const height = Math.round(box.height);
  const strips: PdfPictureStrip[] = [];
  const flags = new Uint8Array(height);
  for (let top = 0; top < height; top += stripHeight) {
    const own = Math.min(stripHeight, height - top);
    const tall = Math.min(own + PDF_STRIP_OVERLAP, height - top);
    const bytes = await capture({ x: box.x, y: box.y + top, width: box.width, height: tall });
    strips.push({ bytes, top, height: tall });
    const rows = quietRows(bytes, PDF_DRAW_SCALE);
    if (rows !== undefined) flags.set(rows.subarray(0, own), top);
  }
  return { strips, quiet: quietRuns(flags) };
}

/** Runs of at least `minimum` quiet rows, `[start, end)`. */
export function quietRuns(flags: Uint8Array, minimum = 4): PdfQuietRun[] {
  const runs: PdfQuietRun[] = [];
  let start = -1;
  for (let row = 0; row <= flags.length; row++) {
    if (row < flags.length && flags[row] === 1) { if (start < 0) start = row; continue; }
    if (start >= 0 && row - start >= minimum) runs.push([start, row]);
    start = -1;
  }
  return runs;
}

/**
 * For each CSS row of an 8-bit, non-interlaced PNG screenshot, 1 when every
 * one of its `scale` device rows is a single colour. Rows are unfiltered one
 * at a time, so a tall strip never needs its whole bitmap in memory.
 */
export function quietRows(data: Buffer, scale: number): Uint8Array | undefined {
  if (data.length < 33 || !data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return undefined;
  let width = 0; let height = 0; let channels = 0;
  const compressed: Buffer[] = [];
  for (let offset = 8; offset + 12 <= data.length;) {
    const size = data.readUInt32BE(offset);
    const type = data.toString("ascii", offset + 4, offset + 8);
    if (offset + 12 + size > data.length) return undefined;
    const chunk = data.subarray(offset + 8, offset + 8 + size);
    if (type === "IHDR") {
      width = chunk.readUInt32BE(0); height = chunk.readUInt32BE(4);
      if (chunk[8] !== 8 || chunk[12] !== 0) return undefined;
      channels = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[chunk[9]!] ?? 0;
    } else if (type === "IDAT") compressed.push(chunk);
    offset += size + 12;
  }
  if (width === 0 || height === 0 || channels === 0 || width * height > PDF_LIMITS.drawnImagePixels) return undefined;
  const stride = width * channels;
  let raw: Buffer;
  try { raw = inflateSync(Buffer.concat(compressed), { maxOutputLength: (stride + 1) * height }); } catch { return undefined; }
  if (raw.length < (stride + 1) * height) return undefined;
  let previous = Buffer.alloc(stride);
  let current = Buffer.alloc(stride);
  const rows = new Uint8Array(Math.floor(height / scale)).fill(1);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const input = y * (stride + 1) + 1;
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? current[x - channels]! : 0;
      const up = previous[x]!;
      const corner = x >= channels ? previous[x - channels]! : 0;
      let predicted: number;
      switch (filter) {
        case 0: predicted = 0; break;
        case 1: predicted = left; break;
        case 2: predicted = up; break;
        case 3: predicted = (left + up) >> 1; break;
        case 4: {
          const p = left + up - corner;
          const pa = Math.abs(p - left); const pb = Math.abs(p - up); const pc = Math.abs(p - corner);
          predicted = pa <= pb && pa <= pc ? left : pb <= pc ? up : corner;
          break;
        }
        default: return undefined;
      }
      current[x] = (raw[input + x]! + predicted) & 0xff;
    }
    const row = Math.floor(y / scale);
    if (row < rows.length && rows[row] === 1) {
      for (let x = channels; x < stride; x += channels) {
        let same = true;
        for (let c = 0; c < Math.min(channels, 3); c++) if (Math.abs(current[x + c]! - current[c]!) > 4) { same = false; break; }
        if (!same) { rows[row] = 0; break; }
      }
    }
    [previous, current] = [current, previous];
  }
  return rows;
}
