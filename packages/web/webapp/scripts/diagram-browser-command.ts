/// <reference types="@vitest/browser/providers/playwright" />

import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type { Page } from "playwright";
import type { BrowserCommand } from "vitest/node";

export interface DiagramRendererCheck {
  readonly csp: string | undefined;
  readonly controlled: boolean;
  /** Same-origin scripts the page fetched between opening the reply and the diagram drawing. */
  readonly firstDiagramChunks: readonly string[];
  readonly firstDiagramGzipBytes: number;
  readonly precached: readonly string[];
  readonly drawnOnline: boolean;
  /** Drawn again after a reload with the network off, with no renderer chunk leaving the browser. */
  readonly drawnOffline: boolean;
  /** Content-Security-Policy violations while the reply opened and its diagram drew. */
  readonly violations: readonly string[];
  /** A hashed file that does not exist, fetched through the service worker. */
  readonly missingAsset: { readonly status: number; readonly cached: boolean };
  /** The note shown when no renderer chunk can be fetched. */
  readonly loadFailureNote: string;
  /** What Try again did once the network was back: drew, or asked for a reload. */
  readonly retried: "drawn" | "reload";
}

/** The synthetic API: one agent and one conversation holding the reply. */
const apiFor = (bootstrap: object, detail: object) => async (page: Page): Promise<void> => {
  await page.route("**/api/v1/**", async route => {
    const path = new URL(route.request().url()).pathname;
    const thread = (detail as { thread: { id: string } }).thread;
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
};

/**
 * The built console with its real server, headers and service worker: a reply
 * holding a Mermaid block is opened once online, then again with the network
 * off, and once with no renderer chunk reachable. Only API data is synthetic.
 */
export const checkDiagramRenderer: BrowserCommand<[bootstrap: object, detail: object, title: string]> = async (context, bootstrap, detail, title) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  const serverUrl = new URL("../../dist/server.js", import.meta.url).href;
  const { startWebServer } = await import(/* @vite-ignore */ serverUrl);
  const dist = new URL("../dist/", import.meta.url).pathname;
  const cache = new URL("../node_modules/.cache/", import.meta.url);
  await mkdir(cache, { recursive: true });
  const root = await mkdtemp(new URL("diagram-renderer-", cache).pathname);
  let server: { port: number; stop(): Promise<void> } | undefined;
  const serveApi = apiFor(bootstrap, detail);
  const conversationButton = `Open ${(detail as { thread: { title: string } }).thread.title}`;
  const browser = await context.page.context().browser()!.newContext({ serviceWorkers: "allow", viewport: { width: 1280, height: 900 } });
  const failing = await context.page.context().browser()!.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 900 } });
  try {
    const handle: { port: number; stop(): Promise<void> } = await startWebServer({
      port: 0, host: "127.0.0.1", stateDir: join(root, "state"), staticDir: dist,
      discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [],
    });
    server = handle;
    const tab = await browser.newPage();
    tab.setDefaultTimeout(30_000);
    const violations: string[] = [];
    await tab.exposeFunction("recordViolation", (detail: string) => violations.push(detail));
    await tab.addInitScript(`
      localStorage.setItem("mono-agent.web.selected-agent", "alpha");
      document.addEventListener("securitypolicyviolation", event => {
        void window.recordViolation(event.effectiveDirective + " " + event.blockedURI + " " + event.sourceFile + ":" + event.lineNumber + ":" + event.columnNumber + " " + event.sample);
      });
    `);
    await serveApi(tab);
    const scripts: string[] = [];
    tab.on("request", request => {
      const url = new URL(request.url());
      if (url.port === String(handle.port) && url.pathname.endsWith(".js")) scripts.push(url.pathname);
    });
    const response = await tab.goto(`http://127.0.0.1:${handle.port}/`);
    const csp = response?.headers()["content-security-policy"];
    await tab.evaluate("navigator.serviceWorker.ready.then(() => undefined)");
    // The first visit installs the worker; the second is answered by it.
    await tab.reload();
    const controlled = await tab.evaluate("navigator.serviceWorker.controller !== null") === true;

    const image = tab.getByRole("img", { name: title, exact: true });
    // Policy violations while a reply opens and its diagram draws, except one
    // that is not the renderer's: the console's schema library probes
    // `new Function` from the app chunk when it first parses, and is refused.
    const diagramViolations: string[] = [];
    const schemaProbe = /^script-src eval \S+\/assets\/index-[\w-]+\.js:/u;
    const open = async (): Promise<boolean> => {
      const from = violations.length;
      await tab.getByRole("button", { name: conversationButton, exact: true }).click();
      await image.waitFor();
      const drawn = await image.evaluate(async node => {
        const shown = node as unknown as { decode(): Promise<void>; naturalHeight: number; src: string };
        await shown.decode();
        return shown.naturalHeight > 150 && shown.src.startsWith("blob:");
      });
      diagramViolations.push(...violations.slice(from).filter(violation => !schemaProbe.test(violation)));
      return drawn;
    };
    const before = scripts.length;
    const drawnOnline = await open();
    const firstDiagramChunks = [...new Set(scripts.slice(before))];

    const worker = await readFile(join(dist, "sw.js"), "utf8");
    const precached = [...worker.matchAll(/\{url:"([^"]+)"/gu)].map(match => `/${match[1]}`);
    let firstDiagramGzipBytes = 0;
    for (const path of firstDiagramChunks) firstDiagramGzipBytes += gzipSync(await readFile(join(dist, path))).byteLength;

    // A hashed file that does not exist is a 404 the renderer cache keeps out.
    const missingAsset = await tab.evaluate(`fetch("/assets/diagram/missing-0000.js").then(async response => ({
      status: response.status,
      cached: await caches.open("diagram-renderer").then(cache => cache.match("/assets/diagram/missing-0000.js")).then(Boolean),
    }))`) as { status: number; cached: boolean };

    // The network is off: the shell comes from the precache, the renderer from
    // its runtime cache, and only the synthetic API answers.
    await browser.setOffline(true);
    // Belt and braces: a renderer chunk that reaches for the network fails.
    let fetchedOffline = 0;
    await browser.route("**/assets/diagram/**", route => { fetchedOffline += 1; return route.abort(); });
    await tab.reload();
    const drawnOffline = await open() && fetchedOffline === 0;

    // No service worker and no renderer chunk reachable: the reader is told
    // the renderer did not load, then the network comes back.
    const fresh = await failing.newPage();
    fresh.setDefaultTimeout(30_000);
    await fresh.addInitScript(`localStorage.setItem("mono-agent.web.selected-agent", "alpha");`);
    await serveApi(fresh);
    await failing.route("**/assets/diagram/**", route => route.abort());
    await fresh.goto(`http://127.0.0.1:${handle.port}/`);
    await fresh.getByRole("button", { name: conversationButton, exact: true }).click();
    const note = fresh.locator(".reply-diagram-note");
    await note.getByText("Couldn't load the diagram renderer.", { exact: true }).waitFor();
    const loadFailureNote = (await note.textContent()) ?? "";
    await failing.unroute("**/assets/diagram/**");
    await fresh.getByRole("button", { name: "Try again", exact: true }).click();
    const drawnAgain = fresh.getByRole("img", { name: title, exact: true });
    const reload = fresh.getByText("Couldn't load the diagram renderer. Reload the console to try again.", { exact: true });
    await drawnAgain.or(reload).waitFor();
    const retried = await drawnAgain.isVisible() ? "drawn" : "reload";
    return {
      csp, controlled, firstDiagramChunks, firstDiagramGzipBytes, precached, drawnOnline, drawnOffline,
      violations: diagramViolations, missingAsset, loadFailureNote, retried,
    };
  } finally {
    await failing.close();
    await browser.close();
    await server?.stop();
    await rm(root, { recursive: true, force: true });
  }
};
