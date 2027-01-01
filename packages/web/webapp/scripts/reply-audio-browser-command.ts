/// <reference types="@vitest/browser/providers/playwright" />

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page, Route } from "playwright";
import type { BrowserCommand } from "vitest/node";
import { syntheticAudio } from "../src/test/synthetic-audio.ts";
import { serveThread } from "./pdf-browser-command.ts";

/**
 * Audio in the console's browser suite. The test page is the Vite server, so a
 * player pointed at the console's own copy is answered here the way the upload
 * route answers it: typed as audio, and in ranges.
 */
export interface ReplyAudioRoute {
  /** A generated tone of this many seconds. */
  readonly seconds: number;
  /** Answer with this status and no audio. */
  readonly status?: number;
  /** Answer with bytes that are not audio at all. */
  readonly junk?: boolean;
  /** Hold every answer this long, as a slow link does. */
  readonly delayMs?: number;
}

const ROUTE = /^\/api\/v1\/uploads\/[^/]+\/content$/u;
/** Per test page: the projects run side by side in one process. */
const pages = new WeakMap<Page, { requests: string[]; installed?: { readonly matcher: (url: URL) => boolean; readonly handler: (route: Route) => Promise<void> } }>();
const stateOf = (page: Page) => pages.get(page) ?? pages.set(page, { requests: [] }).get(page)!;

/** Answer every request a player makes for a durable copy, by path. */
export const routeReplyAudio: BrowserCommand<[Readonly<Record<string, ReplyAudioRoute>>]> = async (context, routes) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  const state = stateOf(context.page);
  const { requests } = state;
  requests.length = 0;
  if (state.installed !== undefined) await context.page.unroute(state.installed.matcher, state.installed.handler);
  const matcher = (url: URL) => ROUTE.test(url.pathname);
  const handler = async (route: Route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const range = /^bytes=(\d+)-(\d*)$/u.exec(request.headers().range ?? "");
    requests.push(range === null ? path : `${path} ${range[0]}`);
    const file = routes[path];
    // Unreferenced: a held answer must not keep the run alive after its test.
    if (file?.delayMs !== undefined) await new Promise((resolve) => { setTimeout(resolve, file.delayMs).unref(); });
    if (file === undefined || file.status !== undefined) {
      await route.fulfill({ status: file?.status ?? 404, json: { error: { code: "attachment_not_found", message: "Attachment not found." } } });
      return;
    }
    const bytes = file.junk === true ? Buffer.alloc(4096, 7) : Buffer.from(syntheticAudio(file.seconds));
    const start = range === null ? 0 : Number(range[1]);
    const end = range === null || range[2] === "" ? bytes.byteLength - 1 : Math.min(Number(range[2]), bytes.byteLength - 1);
    await route.fulfill({
      status: range === null ? 200 : 206,
      headers: {
        "content-type": "audio/wav",
        "accept-ranges": "bytes",
        "content-length": String(end - start + 1),
        ...(range === null ? {} : { "content-range": `bytes ${start}-${end}/${bytes.byteLength}` }),
      },
      body: bytes.subarray(start, end + 1),
    });
  };
  state.installed = { matcher, handler };
  await context.page.route(matcher, handler);
};

/** Every request for a durable copy since the routes were set, with its range. */
export const replyAudioRequests: BrowserCommand<[]> = async (context) => [...stateOf(context.page as Page).requests];

/** A thumb's tap on a control, by its accessible name. */
export const tapReplyAudio: BrowserCommand<[name: string]> = async (context, name) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  await context.iframe.getByRole("button", { name, exact: true }).tap();
};

export interface AudioServerCheck {
  readonly csp: string | undefined;
  /** The page was answered by the console's service worker, as an installed console is. Chromium only. */
  readonly controlled: boolean;
  /** One tap, and the time moved on. */
  readonly played: boolean;
  /** What the player was pointed at: the console's own copy, not a Blob. */
  readonly source: string;
  readonly length: number;
  /** Every answer the upload route gave the player: its status, type and range. */
  readonly answers: readonly { readonly status: number; readonly type: string | undefined; readonly range: string | undefined }[];
  /** Where it played on from after skipping to the last minutes, or -1. */
  readonly skippedTo: number;
  readonly violations: readonly string[];
}

/**
 * One tap on a phone through the real built console: its server, its headers
 * and policy, its shell and service worker, and the real `/uploads/:id/content`
 * route answering the player in ranges. Only the thread data is synthetic.
 */
export const checkAudioServer: BrowserCommand<[bootstrap: object, detail: object, uploadId: string, title: string, seconds: number]> = async (context, bootstrap, detail, uploadId, title, seconds) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  const { startWebServer } = await import(/* @vite-ignore */ new URL("../../dist/server.js", import.meta.url).href);
  const { prepareWebStatePaths } = await import(/* @vite-ignore */ new URL("../../dist/state-paths.js", import.meta.url).href);
  const { DatabaseSync } = await import("node:sqlite");
  const cache = new URL("../node_modules/.cache/", import.meta.url);
  await mkdir(cache, { recursive: true });
  const root = await mkdtemp(new URL("reply-audio-", cache).pathname);
  const thread = (detail as { thread: { title: string } }).thread;
  let server: { port: number; stop(): Promise<void> } | undefined;
  // Playwright answers a worker-controlled page's requests only in Chromium: WebKit runs without the worker.
  const worker = context.page.context().browser()!.browserType().name() === "chromium";
  const browser = await context.page.context().browser()!.newContext({
    serviceWorkers: worker ? "allow" : "block", viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true,
  });
  try {
    const stateDir = join(root, "state");
    server = await startWebServer({
      port: 0, host: "127.0.0.1", stateDir, staticDir: new URL("../dist/", import.meta.url).pathname,
      discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [],
    }) as { port: number; stop(): Promise<void> };
    // The console's durable copy of a reply's audio, as the service keeps one.
    const paths = await prepareWebStatePaths({ stateDir }) as { database: string; uploads: string };
    const bytes = syntheticAudio(seconds);
    const storageName = "reply-audio-fixture.bin";
    await mkdir(paths.uploads, { recursive: true });
    await writeFile(join(paths.uploads, storageName), bytes, { mode: 0o600 });
    const database = new DatabaseSync(paths.database);
    const now = new Date().toISOString();
    database.prepare(`INSERT INTO attachments (id, thread_id, message_id, name, content_type, size_bytes, kind, status, uploaded, origin, storage_name, created_at, updated_at)
      VALUES (?, NULL, NULL, 'talk.wav', 'audio/wav', ?, 'document', 'committed', 1, 'reply', ?, ?, ?)`)
      .run(uploadId, bytes.byteLength, storageName, now, now);
    database.close();

    const tab = await browser.newPage();
    tab.setDefaultTimeout(30_000);
    const violations: string[] = [];
    await tab.exposeFunction("recordViolation", (entry: string) => violations.push(entry));
    await tab.addInitScript(`
      localStorage.setItem("mono-agent.web.selected-agent", "alpha");
      document.addEventListener("securitypolicyviolation", event => {
        void window.recordViolation(event.effectiveDirective + " " + event.blockedURI);
      });
    `);
    await serveThread(tab, bootstrap, detail, async () => undefined);
    const answers: { status: number; type: string | undefined; range: string | undefined }[] = [];
    tab.on("response", (response) => {
      if (new URL(response.url()).pathname !== `/api/v1/uploads/${uploadId}/content`) return;
      const headers = response.headers();
      answers.push({ status: response.status(), type: headers["content-type"], range: headers["content-range"] });
    });
    const response = await tab.goto(`http://127.0.0.1:${server.port}/`);
    const csp = response?.headers()["content-security-policy"];
    let controlled = false;
    if (worker) {
      await tab.evaluate("navigator.serviceWorker.ready.then(() => undefined)");
      // The first visit installs the worker; the second is answered by it.
      await tab.reload();
      controlled = await tab.evaluate("navigator.serviceWorker.controller !== null") === true;
    }
    await tab.getByRole("button", { name: `Open ${thread.title}`, exact: true }).click();
    const play = tab.getByRole("button", { name: `Play ${title}`, exact: true });
    const target = await play.boundingBox();
    if (target === null || target.width < 44 || target.height < 44) throw new Error("Play is smaller than a thumb");
    if (answers.length > 0) throw new Error("The audio was asked for before the tap");
    await play.tap();
    // Page-side code is passed as source: this file is type-checked without the DOM.
    const state = async (): Promise<{ time: number; paused: boolean; source: string; length: number; error: number | null }> => await tab.evaluate(`(() => {
      const media = document.querySelector(".file-row audio");
      return { time: media.currentTime, paused: media.paused, source: new URL(media.src, location.href).pathname, length: media.duration, error: media.error?.code ?? null };
    })()`);
    const advancing = async (from: number): Promise<boolean> => {
      for (const deadline = Date.now() + 15_000; Date.now() < deadline;) {
        const now = await state();
        if (now.error !== null) throw new Error(`Native audio error ${now.error}`);
        if (!now.paused && now.time > from) return true;
        await tab.waitForTimeout(50);
      }
      return false;
    };
    const played = await advancing(0);
    const { source, length } = await state();
    // Skip to the last minutes with one tap. Not with End: that finishes it, and the track leaves.
    const track = tab.getByRole("slider", { name: `Seek ${title}`, exact: true });
    const line = await track.boundingBox();
    if (line === null) throw new Error("The track is not on screen");
    await track.tap({ position: { x: line.width * 0.95, y: line.height / 2 } });
    const skipped = await advancing(length * 0.9);
    return {
      csp, controlled, played, source, length, answers, skippedTo: skipped ? (await state()).time : -1,
      // The console's schema library probes `new Function` and is refused; that is not the player.
      violations: violations.filter((entry) => !entry.startsWith("script-src eval")),
    } satisfies AudioServerCheck;
  } finally {
    await browser.close();
    await server?.stop();
    await rm(root, { recursive: true, force: true });
  }
};
