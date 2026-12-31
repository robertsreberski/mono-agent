/// <reference types="@vitest/browser/providers/playwright" />

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type { Page } from "playwright";
import type { BrowserCommand } from "vitest/node";

/** One PDF the console keeps its own copy of, as the service stores a reply file. */
export interface StoredPdf {
  readonly uploadId: string;
  readonly name: string;
  readonly title: string;
  readonly bytes: readonly number[];
}

export interface PdfServerCheck {
  readonly csp: string | undefined;
  readonly controlled: boolean;
  /** Page 1 of every PDF drawn on its card, and the first one open in the reader. */
  readonly drawnOnline: boolean;
  /** Same-origin `/assets/pdf/` files the page fetched for that. */
  readonly firstPdfFiles: readonly string[];
  readonly firstPdfScriptGzipBytes: number;
  readonly precached: readonly string[];
  /** Drawn again after a reload with the network off, with nothing from `/assets/pdf/` leaving the browser. */
  readonly drawnOffline: boolean;
  /** Content-Security-Policy violations while the PDFs were drawn. */
  readonly violations: readonly string[];
  /** With no renderer reachable, each card was the plain file card with Download, and nothing said "error". */
  readonly fallbackCards: number;
  readonly fallbackAlerts: number;
  /** What the real server answers for pdf.js's data, by path under `/assets/pdf/<version>/`. */
  readonly served: Readonly<Record<string, number>>;
  /** The darkest pixel of each card's page 1, by title, as drawn online (0 black, 255 white). */
  readonly darkest: Readonly<Record<string, number>>;
}

/** pdf.js's data a PDF may ask for: a CJK character map, a standard font, the JBIG2 decoder. */
const DATA = ["cmaps/UniJIS-UTF16-H.bcmap", "standard_fonts/LiberationSans-Regular.ttf", "standard_fonts/FoxitSerif.pfb", "wasm/jbig2_nowasm_fallback.js", "wasm/openjpeg.wasm"];

/**
 * PDFs through the real built console: its server, its headers and policy, its
 * shell and service worker, and the real `/uploads/:id/content` route serving
 * the console's own copies. Only the thread data is synthetic. With the network
 * off the PDFs' bytes are answered here, as the browser's cache answers them
 * in use: Playwright turns that cache off for a page whose requests it routes.
 */
export const checkPdfServer: BrowserCommand<[bootstrap: object, detail: object, pdfs: readonly StoredPdf[]]> = async (context, bootstrap, detail, pdfs) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  const { startWebServer } = await import(/* @vite-ignore */ new URL("../../dist/server.js", import.meta.url).href);
  const { prepareWebStatePaths } = await import(/* @vite-ignore */ new URL("../../dist/state-paths.js", import.meta.url).href);
  const { DatabaseSync } = await import("node:sqlite");
  const dist = new URL("../dist/", import.meta.url).pathname;
  const cache = new URL("../node_modules/.cache/", import.meta.url);
  await mkdir(cache, { recursive: true });
  const root = await mkdtemp(new URL("pdf-server-", cache).pathname);
  const thread = (detail as { thread: { id: string; title: string } }).thread;
  const conversation = `Open ${thread.title}`;
  let server: { port: number; stop(): Promise<void> } | undefined;
  const browser = await context.page.context().browser()!.newContext({ serviceWorkers: "allow", viewport: { width: 1280, height: 900 } });
  const failing = await context.page.context().browser()!.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 900 } });
  try {
    const stateDir = join(root, "state");
    server = await startWebServer({
      port: 0, host: "127.0.0.1", stateDir, staticDir: dist,
      discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [],
    }) as { port: number; stop(): Promise<void> };
    const port = server.port;
    // The console's durable copies, as the service keeps them for reply PDFs.
    const paths = await prepareWebStatePaths({ stateDir }) as { database: string; uploads: string };
    await mkdir(paths.uploads, { recursive: true });
    const database = new DatabaseSync(paths.database);
    const now = new Date().toISOString();
    for (const pdf of pdfs) {
      const storageName = `${pdf.uploadId}.bin`;
      await writeFile(join(paths.uploads, storageName), Buffer.from(pdf.bytes), { mode: 0o600 });
      database.prepare(`INSERT INTO attachments (id, thread_id, message_id, name, content_type, size_bytes, kind, status, uploaded, origin, storage_name, created_at, updated_at)
        VALUES (?, NULL, NULL, ?, 'application/pdf', ?, 'document', 'committed', 1, 'reply', ?, ?, ?)`)
        .run(pdf.uploadId, pdf.name, pdf.bytes.length, storageName, now, now);
    }
    database.close();

    const tab = await browser.newPage();
    tab.setDefaultTimeout(30_000);
    const violations: string[] = [];
    await tab.exposeFunction("recordViolation", (entry: string) => violations.push(entry));
    await tab.addInitScript(`
      localStorage.setItem("mono-agent.web.selected-agent", "alpha");
      document.addEventListener("securitypolicyviolation", event => {
        void window.recordViolation(event.effectiveDirective + " " + event.blockedURI + " " + event.sourceFile);
      });
    `);
    let offline = false;
    await serveThread(tab, bootstrap, detail, async (path) => {
      if (!offline) return undefined;
      const pdf = pdfs.find((candidate) => path === `/api/v1/uploads/${candidate.uploadId}/content`);
      return pdf === undefined ? undefined : Buffer.from(pdf.bytes);
    });
    const files: string[] = [];
    tab.on("request", (request) => {
      const url = new URL(request.url());
      if (url.port === String(port) && url.pathname.startsWith("/assets/pdf/")) files.push(url.pathname);
    });

    const darkest: Record<string, number> = {};
    /** Opens the conversation; true once every card shows page 1 and the reader draws the first PDF. */
    const open = async (): Promise<boolean> => {
      await tab.getByRole("button", { name: conversation, exact: true }).click();
      for (const pdf of pdfs) {
        const image = tab.getByRole("img", { name: `Page 1 of ${pdf.title}`, exact: true });
        await image.waitFor();
        if (!await image.evaluate(async (node) => {
          const shown = node as unknown as { decode(): Promise<void>; naturalWidth: number };
          await shown.decode();
          return shown.naturalWidth > 0;
        })) return false;
        darkest[pdf.title] ??= await image.evaluate((node) => {
          const shown = node as unknown as { naturalWidth: number; naturalHeight: number; ownerDocument: { createElement(name: string): unknown } };
          const canvas = shown.ownerDocument.createElement("canvas") as { width: number; height: number; getContext(kind: string): { drawImage(image: unknown, x: number, y: number): void; getImageData(x: number, y: number, w: number, h: number): { data: Uint8ClampedArray } } };
          canvas.width = shown.naturalWidth;
          canvas.height = shown.naturalHeight;
          const context = canvas.getContext("2d");
          context.drawImage(shown, 0, 0);
          const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
          let low = 255;
          for (let index = 0; index < pixels.length; index += 4) low = Math.min(low, pixels[index]!, pixels[index + 1]!, pixels[index + 2]!);
          return low;
        });
      }
      await tab.getByRole("button", { name: `Open ${pdfs[0]!.title}`, exact: true }).click();
      const dialog = tab.getByRole("dialog");
      await tab.locator(".pdf-page canvas[width]:not([width='0'])").first().waitFor();
      const drawn = await tab.locator(".pdf-page canvas").first().evaluate((canvas) => (canvas as unknown as { width: number }).width > 0);
      await tab.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      return drawn;
    };

    const response = await tab.goto(`http://127.0.0.1:${port}/`);
    const csp = response?.headers()["content-security-policy"];
    await tab.evaluate("navigator.serviceWorker.ready.then(() => undefined)");
    // The first visit installs the worker; the second is answered by it.
    await tab.reload();
    const controlled = await tab.evaluate("navigator.serviceWorker.controller !== null") === true;
    const before = files.length;
    const drawnOnline = await open();
    const firstPdfFiles = [...new Set(files.slice(before))];
    let firstPdfScriptGzipBytes = 0;
    for (const path of firstPdfFiles.filter((file) => file.endsWith(".js"))) {
      firstPdfScriptGzipBytes += gzipSync(await readFile(join(dist, path))).byteLength;
    }
    const version = /^\/assets\/pdf\/([^/]+)\//u.exec(firstPdfFiles.find((path) => /^\/assets\/pdf\/[^/]+\//u.test(path)) ?? "")?.[1];
    const served: Record<string, number> = {};
    for (const path of DATA) {
      served[path] = (await fetch(`http://127.0.0.1:${port}/assets/pdf/${version}/${path}`)).status;
    }
    const worker = await readFile(join(dist, "sw.js"), "utf8");
    const precached = [...worker.matchAll(/\{url:"([^"]+)"/gu)].map((match) => `/${match[1]}`);

    // The network is off: the shell from the precache, pdf.js from its runtime cache.
    await browser.setOffline(true);
    offline = true;
    let fetchedOffline = 0;
    await browser.route("**/assets/pdf/**", (route) => { fetchedOffline += 1; return route.abort(); });
    await tab.reload();
    const drawnOffline = await open() && fetchedOffline === 0;

    // No service worker and no pdf.js reachable: each PDF is its plain file card.
    const fresh = await failing.newPage();
    fresh.setDefaultTimeout(30_000);
    await fresh.addInitScript(`localStorage.setItem("mono-agent.web.selected-agent", "alpha");`);
    await serveThread(fresh, bootstrap, detail, async () => undefined);
    await failing.route("**/assets/pdf/**", (route) => route.abort());
    await fresh.goto(`http://127.0.0.1:${port}/`);
    await fresh.getByRole("button", { name: conversation, exact: true }).click();
    for (const pdf of pdfs) await fresh.getByRole("region", { name: `File attachment: ${pdf.name}`, exact: true }).waitFor();
    const fallbackCards = await fresh.locator(".reply-attachment .reply-part-action").count();
    const fallbackAlerts = await fresh.getByRole("alert").count();
    return {
      csp, controlled, drawnOnline, firstPdfFiles, firstPdfScriptGzipBytes, precached, drawnOffline,
      // The console's schema library probes `new Function` from the app chunk and is refused; that is not pdf.js.
      violations: violations.filter((entry) => !/^script-src eval \S+\/assets\/index-[\w-]+\.js$/u.test(entry)),
      fallbackCards, fallbackAlerts, served, darkest,
    };
  } finally {
    await failing.close();
    await browser.close();
    await server?.stop();
    await rm(root, { recursive: true, force: true });
  }
};

/** The synthetic thread data; the console's own files go to the real server unless `stored` answers them. */
async function serveThread(page: Page, bootstrap: object, detail: object, stored: (path: string) => Promise<Buffer | undefined>): Promise<void> {
  const thread = (detail as { thread: { id: string } }).thread;
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith("/api/v1/uploads/")) {
      const bytes = await stored(path);
      if (bytes === undefined) {
        await route.fallback();
        return;
      }
      await route.fulfill({ body: bytes, headers: { "content-type": "application/octet-stream", "content-length": String(bytes.byteLength) } });
      return;
    }
    const body = path === "/api/v1/bootstrap" ? bootstrap
      : path === `/api/v1/threads/${thread.id}` ? detail
      : path === "/api/v1/threads" ? { threads: [thread] }
      : path === "/api/v1/threads/active" ? { threads: [], total: 0, truncated: false, runningCounts: {} }
      : path.endsWith("/skills") ? { status: "unsupported", items: [] }
      : path === "/api/v1/host/update" ? { update: { state: "unsupported", reason: "not_managed" }, checking: false }
      : path.endsWith("/projects") || path.endsWith("/tags") ? []
      : path.endsWith("/events") ? null : {};
    await route.fulfill(body === null
      ? { contentType: "text/event-stream", body: ": synthetic idle\n\n" }
      : { json: body });
  });
}
