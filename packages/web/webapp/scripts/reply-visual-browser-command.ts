/// <reference types="@vitest/browser/providers/playwright" />

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Frame, Page, Route } from "playwright";
import type { BrowserCommand } from "vitest/node";
import { isWholeDocument, replyVisualHeaders, replyVisualPreamble } from "../../src/reply-visual-kit.ts";
import type { WebTheme } from "../../src/appearance-contract.ts";

/**
 * HTML visuals in the console's browser suite. The test page is the Vite
 * server, so `/visual` requests from its frames are answered here with exactly
 * what the console server sends: the same headers and the same preamble in
 * front of the file (`server.ts` builds them from the same module; its own
 * test checks the two routes byte for byte).
 */
export interface ReplyVisualRoutes {
  /** Page bytes by part id (signed route) or upload id (durable route). */
  readonly pages: Readonly<Record<string, string>>;
  readonly theme?: WebTheme;
  /** Ids whose page is never served: the route answers 404. */
  readonly unreachable?: readonly string[];
  /** Tokens the route treats as expired (401, `reply_access_expired`). */
  readonly expiredTokens?: readonly string[];
  /**
   * Keep this process busy for so many milliseconds right after it answers a page, as a loaded machine is:
   * the page then says it is ready before Playwright has noted its frame's address.
   */
  readonly busyAfterMs?: number;
}

const requests: string[] = [];
let installed: { readonly matcher: (url: URL) => boolean; readonly handler: (route: Route) => Promise<void> } | undefined;

const ROUTE = /\/(?:reply-attachments|uploads)\/([^/]+)\/visual$/u;

/** Answer every `/visual` request from the test page's frames, as the console server would. */
export const routeReplyVisuals: BrowserCommand<[ReplyVisualRoutes]> = async (context, routes) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  requests.length = 0;
  if (installed !== undefined) await context.page.unroute(installed.matcher, installed.handler);
  const matcher = (url: URL) => ROUTE.test(url.pathname);
  const handler = async (route: Route) => {
    const url = new URL(route.request().url());
    requests.push(`${url.pathname}${url.search}`);
    const id = decodeURIComponent(ROUTE.exec(url.pathname)![1]!);
    const page = routes.pages[id];
    if (routes.expiredTokens?.includes(url.searchParams.get("token") ?? "")) {
      await route.fulfill({ status: 401, json: { error: { code: "reply_access_expired", message: "The reply part access has expired." } } });
      return;
    }
    if (page === undefined || routes.unreachable?.includes(id)) {
      await route.fulfill({ status: 404, json: { error: { code: "reply_part_not_found", message: "The reply part is unavailable." } } });
      return;
    }
    await route.fulfill({
      status: 200,
      headers: { ...replyVisualHeaders([]) },
      body: replyVisualPreamble(routes.theme ?? "evergreen", isWholeDocument(page.slice(0, 1024))) + page,
    });
    const busyUntil = Date.now() + (routes.busyAfterMs ?? 0);
    while (Date.now() < busyUntil) { /* Nothing else in this process runs meanwhile. */ }
  };
  installed = { matcher, handler };
  await context.page.route(matcher, handler);
};

/** Every `/visual` request the frames made since the routes were set. */
export const replyVisualRequests: BrowserCommand<[]> = async () => [...requests];

export interface VisualFrameReport {
  readonly url: string;
  /** Sideways overflow of the page, in px. */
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
  /** Rows the first kit grid of stats takes, and the width of the first chart. */
  readonly statRows: number;
  readonly chartWidth: number | undefined;
  /** Nested frames: whether they got the preamble, and their box against their content. */
  readonly nested: readonly { readonly preamble: boolean; readonly frameHeight: number; readonly contentHeight: number; readonly textColor: string }[];
  /** Whether a request to the network was refused. */
  readonly networkBlocked: boolean;
}

async function report(frame: Frame): Promise<VisualFrameReport> {
  const own = await frame.evaluate(`(async () => {
    const root = document.documentElement;
    let evalWorks = false;
    try { evalWorks = eval("1 + 1") === 2; } catch {}
    let networkBlocked = false;
    try { await fetch("/api/v1/bootstrap"); } catch { networkBlocked = true; }
    return {
      url: location.href,
      overflowX: Math.max(0, root.scrollWidth - root.clientWidth),
      width: root.clientWidth,
      height: Math.ceil(root.getBoundingClientRect().height),
      kit: document.querySelector("style[data-mono-visual-kit]") !== null,
      bodyDisplay: getComputedStyle(document.body).display,
      standards: document.compatMode === "CSS1Compat",
      lang: root.lang,
      theme: root.dataset.theme,
      scheme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
      textColor: getComputedStyle(root).color,
      origin: String(self.origin),
      evalWorks,
      diagramImages: document.querySelectorAll('img[src^="data:image/svg+xml"]').length,
      statRows: new Set([...document.querySelectorAll(".grid > .stat")].map((stat) => Math.round(stat.getBoundingClientRect().top))).size,
      chartWidth: document.querySelector(".chart")?.getBoundingClientRect().width,
      networkBlocked,
    };
  })()`) as Omit<VisualFrameReport, "nested">;
  const nested = [];
  // Measured inside the visual, in its own CSS pixels: the test page may be scaled.
  const heights = await frame.evaluate(`[...document.querySelectorAll("iframe")].map((element) => Math.round(element.getBoundingClientRect().height))`) as number[];
  for (const [index, child] of frame.childFrames().entries()) {
    const frameHeight = heights[index] ?? 0;
    const inner = await child.evaluate(`({
      preamble: document.querySelector("style[data-mono-visual]") !== null,
      contentHeight: Math.ceil(document.documentElement.getBoundingClientRect().height),
      textColor: getComputedStyle(document.documentElement).color,
    })`) as { preamble: boolean; contentHeight: number; textColor: string };
    nested.push({ ...inner, frameHeight });
  }
  return { ...own, nested };
}

/** What each visual frame on the test page looks like from the inside. */
export const inspectReplyVisuals: BrowserCommand<[]> = async (context) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  const frames = context.page.frames().filter((frame) => ROUTE.test(new URL(frame.url(), "http://x").pathname));
  return await Promise.all(frames.map(report));
};

/**
 * How long a lookup waits for a frame. A page can say it is ready before Playwright has noted its address:
 * the page's message and Playwright's own news of the frame travel separately.
 */
const FRAME_WAIT_MS = 5_000;

/** What `find` returns, looked for every 100 ms until it is there or the wait is over. */
async function awaited<T>(page: Page, find: () => T | undefined): Promise<T | undefined> {
  const deadline = Date.now() + FRAME_WAIT_MS;
  for (;;) {
    const found = find();
    if (found !== undefined || Date.now() >= deadline) return found;
    await page.waitForTimeout(100);
  }
}

/** Tab into the first visual frame that has controls and report its focused element and frame box. */
export const focusInsideReplyVisual: BrowserCommand<[]> = async (context) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  const page = context.page as Page;
  const frame = await awaited(page, () => page.frames().find((candidate) => ROUTE.test(new URL(candidate.url(), "http://x").pathname)
    && candidate.childFrames().length === 0));
  if (frame === undefined) throw new Error("No visual frame");
  return await frame.evaluate(`(() => {
    const control = document.querySelector("input, button, select");
    control.focus();
    const box = control.getBoundingClientRect();
    const root = document.documentElement;
    return { tag: control.tagName, left: box.left, right: root.clientWidth - box.right, top: box.top, padding: getComputedStyle(root).paddingLeft };
  })()`);
};

export interface VisualEndReport {
  readonly url: string;
  /** The frame's own height, as the page sees it. */
  readonly viewport: number;
  readonly scrollHeight: number;
  /** Content past the frame can be scrolled to by the reader. */
  readonly scrollable: boolean;
  /** `#end`, the page's last element, is on screen after scrolling to the bottom. */
  readonly endReachable: boolean;
  readonly nested: readonly Omit<VisualEndReport, "nested" | "url">[];
}

const END = `(() => {
  const root = document.documentElement;
  const overflow = root.scrollHeight > root.clientHeight + 1;
  const style = getComputedStyle(root).overflowY;
  root.scrollTop = root.scrollHeight;
  const end = document.getElementById("end");
  const box = end === null ? undefined : end.getBoundingClientRect();
  return {
    viewport: innerHeight,
    scrollHeight: root.scrollHeight,
    scrollable: !overflow || style === "auto" || style === "scroll",
    endReachable: box !== undefined && box.bottom <= innerHeight + 1 && box.bottom > 0,
  };
})()`;

/** Scroll each visual (and each page nested in it) to its end and say whether its last element shows. */
export const reachEndOfReplyVisuals: BrowserCommand<[]> = async (context) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  const frames = context.page.frames().filter((frame) => ROUTE.test(new URL(frame.url(), "http://x").pathname));
  return await Promise.all(frames.map(async (frame) => {
    const own = await frame.evaluate(END) as Omit<VisualEndReport, "nested" | "url">;
    const nested = await Promise.all(frame.childFrames().map(async (child) => await child.evaluate(END) as Omit<VisualEndReport, "nested" | "url">));
    return { url: frame.url(), ...own, nested };
  }));
};

/** Focus the first button inside the most recently opened visual and press Escape there. */
export const pressEscapeInReplyVisual: BrowserCommand<[]> = async (context) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  const frames = context.page.frames().filter((frame) => ROUTE.test(new URL(frame.url(), "http://x").pathname));
  const frame = frames.at(-1);
  if (frame === undefined) throw new Error("No visual frame");
  // Focus crosses processes, so a key can still go to the frame that had it
  // before. Press again only if this page never heard the key: one it heard
  // and did not act on stays a failure of the test.
  await frame.evaluate("window.escapeHeard = false; addEventListener('keydown', (event) => { if (event.key === 'Escape') window.escapeHeard = true; }, { capture: true, once: true })");
  for (let attempt = 0; attempt < 3; attempt++) {
    await frame.locator("button").first().focus();
    await context.page.keyboard.press("Escape");
    // A page that is gone was closed by the key.
    const heard = await frame.waitForFunction("window.escapeHeard", undefined, { timeout: 1_000 })
      .then(() => true, () => frame.isDetached());
    if (heard) return;
  }
  throw new Error("The visual never received the Escape key.");
};

export interface VisualServerCheck {
  /** The headers the real `/visual` route answered with. */
  readonly status: number | undefined;
  readonly csp: string | undefined;
  readonly connectionAllowlist: string | undefined;
  readonly ready: boolean;
  /** A fetch from inside the page was refused. */
  readonly fetchBlocked: boolean;
  readonly controlled: boolean;
  /** Opened again with the service worker answering the shell. */
  readonly readyControlled: boolean;
  readonly violations: readonly string[];
}

/**
 * A stored HTML attachment through the real built console: its server, its
 * shell and service worker, and the real `/visual` route. Only the thread data
 * is synthetic; the page's bytes are the console's own durable copy on disk.
 */
export const checkVisualServer: BrowserCommand<[bootstrap: object, detail: object, uploadId: string, html: string]> = async (context, bootstrap, detail, uploadId, html) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  const { startWebServer } = await import(/* @vite-ignore */ new URL("../../dist/server.js", import.meta.url).href);
  const { prepareWebStatePaths } = await import(/* @vite-ignore */ new URL("../../dist/state-paths.js", import.meta.url).href);
  const { DatabaseSync } = await import("node:sqlite");
  const cache = new URL("../node_modules/.cache/", import.meta.url);
  await mkdir(cache, { recursive: true });
  const root = await mkdtemp(new URL("reply-visual-", cache).pathname);
  const thread = (detail as { thread: { id: string; title: string } }).thread;
  let server: { port: number; stop(): Promise<void> } | undefined;
  const browser = await context.page.context().browser()!.newContext({ serviceWorkers: "allow", viewport: { width: 1280, height: 900 } });
  try {
    const stateDir = join(root, "state");
    server = await startWebServer({
      port: 0, host: "127.0.0.1", stateDir, staticDir: new URL("../dist/", import.meta.url).pathname,
      discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [],
    }) as { port: number; stop(): Promise<void> };
    // The console's durable copy of a reply visual, as the service keeps one.
    const paths = await prepareWebStatePaths({ stateDir }) as { database: string; uploads: string };
    const storageName = "reply-visual-fixture.bin";
    await mkdir(paths.uploads, { recursive: true });
    await writeFile(join(paths.uploads, storageName), html, { mode: 0o600 });
    const database = new DatabaseSync(paths.database);
    const now = new Date().toISOString();
    database.prepare(`INSERT INTO attachments (id, thread_id, message_id, name, content_type, size_bytes, kind, status, uploaded, origin, storage_name, created_at, updated_at)
      VALUES (?, NULL, NULL, 'latency.html', 'text/html', ?, 'document', 'committed', 1, 'reply', ?, ?, ?)`)
      .run(uploadId, Buffer.byteLength(html), storageName, now, now);
    database.close();

    const tab = await browser.newPage();
    tab.setDefaultTimeout(30_000);
    const violations: string[] = [];
    await tab.exposeFunction("recordViolation", (entry: string) => violations.push(entry));
    await tab.addInitScript(`
      if (window === window.top) localStorage.setItem("mono-agent.web.selected-agent", "alpha");
      document.addEventListener("securitypolicyviolation", event => {
        void window.recordViolation(event.effectiveDirective + " " + event.blockedURI);
      });
    `);
    const probes: string[] = [];
    tab.on("request", (request) => { probes.push(new URL(request.url()).pathname); });
    await serveThread(tab, bootstrap, detail, probes);
    let visual: { status: number; headers: Record<string, string> } | undefined;
    tab.on("response", (response) => {
      if (/\/uploads\/[^/]+\/visual$/u.test(new URL(response.url()).pathname)) {
        visual = { status: response.status(), headers: response.headers() };
      }
    });
    const open = async (): Promise<boolean> => {
      await tab.getByRole("button", { name: `Open ${thread.title}`, exact: true }).click();
      await tab.locator("iframe.reply-visual:not(.is-waiting)").waitFor();
      return true;
    };
    await tab.goto(`http://127.0.0.1:${server.port}/`);
    const ready = await open();
    const frame = tab.frames().find((candidate) => /\/visual$/u.test(new URL(candidate.url()).pathname));
    // A uniquely named no-cors probe: blocked means it never reached the route.
    const probe = `/api/v1/visual-network-probe-${Date.now()}`;
    if (frame !== undefined) {
      await frame.evaluate(`fetch(${JSON.stringify(probe)}, { mode: "no-cors" }).then(() => undefined, () => undefined)`);
      await tab.waitForTimeout(300);
    }
    const fetchBlocked = frame !== undefined && !probes.includes(probe);
    await tab.evaluate("navigator.serviceWorker.ready.then(() => undefined)");
    await tab.reload();
    const controlled = await tab.evaluate("navigator.serviceWorker.controller !== null") === true;
    const readyControlled = await open();
    return {
      status: visual?.status,
      csp: visual?.headers["content-security-policy"],
      connectionAllowlist: visual?.headers["connection-allowlist"],
      ready, fetchBlocked, controlled, readyControlled,
      violations: violations.filter((entry) => !entry.startsWith("script-src eval")),
    };
  } finally {
    await browser.close();
    await server?.stop();
    await rm(root, { recursive: true, force: true });
  }
};

/** The synthetic thread data; the console's own files and `/visual` go to the real server. */
async function serveThread(page: Page, bootstrap: object, detail: object, seen: string[]): Promise<void> {
  const thread = (detail as { thread: { id: string } }).thread;
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    seen.push(path);
    if (path.startsWith("/api/v1/uploads/")) {
      await route.fallback();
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

export interface VisualTree {
  readonly hosts: number;
  readonly text: string;
  readonly height: number;
  readonly children: readonly VisualTree[];
}

async function tree(frame: Frame): Promise<VisualTree> {
  const own = await frame.evaluate(`({
    hosts: document.querySelectorAll("script[data-mono-visual]").length,
    text: document.body ? document.body.innerText.trim() : "",
    height: Math.round(innerHeight),
  })`) as Omit<VisualTree, "children">;
  return { ...own, children: await Promise.all(frame.childFrames().map(tree)) };
}

/** Each visual frame and the pages nested in it: host scripts, text and height. */
export const replyVisualTrees: BrowserCommand<[]> = async (context) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  const frames = context.page.frames().filter((frame) => ROUTE.test(new URL(frame.url(), "http://x").pathname));
  return await Promise.all(frames.map(tree));
};

/**
 * Sound in a visual. `navigator.audioSession` exists only in Safari; this
 * gives it to every visual frame whose part id starts with `sound-`, before
 * the frame script runs, and records what happens to media elements and
 * AudioContexts in every visual frame. Installed once per page; frames of other ids
 * only gain the record.
 */
const soundRecorded = new WeakSet<object>();
const SOUND_RECORD = `(() => {
  if (!/\\/(?:reply-attachments|uploads)\\/[^/]+\\/visual$/.test(location.pathname)) return;
  const log = [];
  const media = [];
  Object.defineProperty(window, "__monoSound", { value: { log, media } });
  if (location.pathname.includes("/sound-") && !("audioSession" in navigator)) {
    Object.defineProperty(Navigator.prototype, "audioSession", { configurable: true, get: () => ({ type: "auto" }) });
  }
  const play = HTMLMediaElement.prototype.play;
  const pause = HTMLMediaElement.prototype.pause;
  HTMLMediaElement.prototype.play = function () {
    if (!media.includes(this)) media.push(this);
    log.push("play " + String(this.src).slice(0, 21) + (this.loop ? " loop" : "") + (navigator.userActivation && navigator.userActivation.isActive ? " in a tap" : ""));
    return play.call(this);
  };
  HTMLMediaElement.prototype.pause = function () {
    log.push("pause");
    return pause.call(this);
  };
  const Native = window.AudioContext;
  window.AudioContext = new Proxy(Native, {
    construct(target, args, newTarget) {
      log.push("construct");
      return Reflect.construct(target, args, newTarget);
    },
  });
  Native.prototype.constructor = window.AudioContext;
})();`;

export const recordVisualSound: BrowserCommand<[]> = async (context) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  if (soundRecorded.has(context.page)) return;
  soundRecorded.add(context.page);
  await context.page.addInitScript(SOUND_RECORD);
};

/**
 * The frame of one visual, by its part id, waiting a bounded time for Playwright to know the frame: a case
 * asks for it as soon as the page has said it is ready. A frame that never appears is an error that names the
 * id and the addresses Playwright does have.
 */
const visualFrame = async (context: Parameters<BrowserCommand<[]>>[0], id: string, nth = 0): Promise<Frame> => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  const page = context.page as Page;
  const path = (frame: Frame) => new URL(frame.url(), "http://x").pathname;
  const frame = await awaited(page, () => page.frames().filter((each) => ROUTE.test(path(each)) && path(each).includes(`/${id}/`))[nth]);
  if (frame === undefined) {
    throw new Error(`No visual frame for ${id} after ${FRAME_WAIT_MS} ms; frames: ${page.frames().map((each) => each.url() || "(no address)").join(", ")}`);
  }
  return frame;
};

/** A real click on a button inside one visual: a tap, with the user activation it brings. */
export const tapInReplyVisual: BrowserCommand<[id: string, name: string, nth?: number]> = async (context, id, name, nth = 0) => {
  await (await visualFrame(context, id, nth)).getByRole("button", { name, exact: true }).click();
};

export interface VisualSoundReport {
  readonly log: readonly string[];
  /** Whether each media element the page or the script played is paused now. */
  readonly paused: readonly boolean[];
  readonly audioSession: boolean;
  /** `AudioContext.prototype.resume` is still the browser's own function. */
  readonly nativeResume: boolean;
  /** What the page wrote into `#out`. */
  readonly out: string;
}

export const visualSound: BrowserCommand<[id: string, nth?: number]> = async (context, id, nth = 0) =>
  await (await visualFrame(context, id, nth)).evaluate(`(() => {
    const record = window.__monoSound || { log: [], media: [] };
    return {
      log: [...record.log],
      paused: record.media.map((element) => element.paused),
      audioSession: "audioSession" in navigator,
      nativeResume: String(AudioContext.prototype.resume) === "function resume() { [native code] }",
      out: (document.getElementById("out") || {}).textContent || "",
    };
  })()`) as VisualSoundReport;

/**
 * Errors inside visual frames: uncaught ones, unhandled promise rejections
 * and `console.error`, recorded from before any of the page's scripts run,
 * in `window.__monoErrors`.
 * Installed once per page, for every visual frame.
 */
const errorsRecorded = new WeakSet<object>();
const ERROR_RECORD = `(() => {
  if (!/\\/(?:reply-attachments|uploads)\\/[^/]+\\/visual$/.test(location.pathname) && location.protocol !== "about:") return;
  const errors = [];
  Object.defineProperty(window, "__monoErrors", { value: errors });
  addEventListener("error", (event) => errors.push(String(event.message)));
  addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    errors.push("Unhandled rejection: " + (reason instanceof Error ? reason.message : String(reason)));
  });
  const original = console.error;
  console.error = (...args) => { errors.push(args.map(String).join(" ")); original.apply(console, args); };
})();`;

export const recordVisualErrors: BrowserCommand<[]> = async (context) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  if (errorsRecorded.has(context.page)) return;
  errorsRecorded.add(context.page);
  await context.page.addInitScript(ERROR_RECORD);
};

/** Run an expression inside one visual frame, or the first page nested in it, and return its (JSON) value. */
export const evaluateInReplyVisual: BrowserCommand<[id: string, expression: string, nested?: boolean]> = async (context, id, expression, nested = false) => {
  const frame = await visualFrame(context, id);
  // A nested page's frame is noted the same way, a moment after its own page is.
  const target = nested ? await awaited(context.page as Page, () => frame.childFrames()[0]) : frame;
  if (target === undefined) throw new Error(`No nested page in ${id} after ${FRAME_WAIT_MS} ms`);
  return await target.evaluate(expression);
};

/**
 * A real click on an element of one visual, found by its role and exact name.
 * `force` clicks one marked `aria-disabled`, which Playwright otherwise waits on.
 */
export const clickInReplyVisual: BrowserCommand<[id: string, role: string, name: string, force?: boolean]> = async (context, id, role, name, force = false) => {
  await (await visualFrame(context, id)).getByRole(role as Parameters<Frame["getByRole"]>[0], { name, exact: true }).click({ force });
};

/** Focus an element of one visual, found by its role and exact name, and press a key there. */
export const pressInReplyVisual: BrowserCommand<[id: string, role: string, name: string, key: string, nth?: number]> = async (context, id, role, name, key, nth = 0) => {
  await (await visualFrame(context, id, nth)).getByRole(role as Parameters<Frame["getByRole"]>[0], { name, exact: true }).press(key);
};

/** Press a key wherever focus is now. */
export const pressKey: BrowserCommand<[key: string]> = async (context, key) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  await context.page.keyboard.press(key);
};

/** A runner tall enough that a whole visual fits the test frame at one CSS px per pixel. */
export const prepareVisualKitScreenshots: BrowserCommand<[height: number]> = async (context, height) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  await context.page.setViewportSize({ width: 1440, height });
};

/** The source that holds the `mono-agent-visuals` guide, whose HTML examples the suite draws. */
export const visualsGuideSource: BrowserCommand<[]> = async () =>
  await readFile(new URL("../../../app/src/skills/project-skills.ts", import.meta.url), "utf8");
