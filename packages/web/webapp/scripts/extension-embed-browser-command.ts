/// <reference types="@vitest/browser/providers/playwright" />

import { strict as assert } from "node:assert";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import type { Page, Request, Response } from "playwright";
import type { BrowserCommand } from "vitest/node";
import { readComposerLine, typeComposerLine } from "./composer-browser";
import {
  CHROME_EXTENSION_ID,
  CHROME_EXTENSION_MANIFEST_KEY,
  chromeExtensionIdFromManifestKey,
} from "../../src/browser-extension.js";

/**
 * The console inside a real Chrome extension page, end to end: the built
 * server and shell with their real headers and service worker, Chromium with
 * two unpacked fixture extensions (the pinned production key and a
 * development key), a fictional agent behind a fake operator endpoint.
 *
 * `chrome.sidePanel.open()` needs a user gesture, so the side-panel document
 * is opened as an extension tab: same origin, same document, same iframe.
 */

const SIDE_PANEL_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>mono-agent</title>
<style>html,body{margin:0;height:100%}iframe{border:0;width:100%;height:100%;display:block}</style>
</head><body><script type="module" src="sidepanel.js"></script></body></html>
`;

// Fixture only: the real side panel lives in the extension package (PR D).
const SIDE_PANEL_JS = `const params = new URLSearchParams(location.search);
const consoleUrl = new URL(params.get("console"));
consoleUrl.searchParams.set("embed", "sidepanel");
const frame = document.createElement("iframe");
frame.id = "console";
frame.allow = "microphone; clipboard-read; clipboard-write";
frame.src = consoleUrl.href;
document.body.append(frame);
window.__fromConsole = [];
window.addEventListener("message", (event) => {
  if (event.origin === consoleUrl.origin && event.source === frame.contentWindow) window.__fromConsole.push(event.data);
});
window.__postToConsole = (message) => frame.contentWindow.postMessage(message, consoleUrl.origin);
`;

async function writeExtension(directory: string, name: string, key: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "manifest.json"), JSON.stringify({
    manifest_version: 3, name, version: "0.0.1", key,
    permissions: ["sidePanel"], side_panel: { default_path: "sidepanel.html" },
    // Like the real extension: with host access the framed console shares the
    // operator's first-party storage and service worker instead of a
    // partitioned copy.
    host_permissions: ["http://127.0.0.1/*", "http://localhost/*"],
  }));
  await writeFile(join(directory, "sidepanel.html"), SIDE_PANEL_HTML);
  await writeFile(join(directory, "sidepanel.js"), SIDE_PANEL_JS);
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => typeof address === "object" && address !== null ? resolve(address.port) : reject(new Error("no port")));
    });
  });
}

// The console can select a thread during bootstrap, before its row appears.
// Install before navigation. Hold delivery, not the native request: on unmount
// an aborted route with no terminal action can block unrouteAll({behavior: "wait"}).
export async function withPendingPanelStatus(panel: Page, base: string, url: string, inspect: () => Promise<void>): Promise<void> {
  type TestWindow = typeof globalThis & { location: { origin: string }; releaseStatus?: () => number };
  const script = await panel.addInitScript(origin => {
    const scope = globalThis as TestWindow;
    if (scope.location.origin !== origin) return;
    const original = scope.fetch;
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    let reads = 0;
    scope.fetch = async (...args) => {
      if (args[0] !== "/api/v1/browser/status") return original(...args);
      reads++;
      const response = await original(...args);
      await gate;
      return response;
    };
    scope.releaseStatus = () => {
      delete scope.releaseStatus;
      scope.fetch = original;
      resume();
      return reads;
    };
  }, base);
  const frame = panel.frameLocator("#console");
  try {
    await panel.goto(url);
    await frame.getByRole("button", { name: "Open New conversation" }).click();
  } finally {
    await script.dispose();
  }
  let reads: number;
  try {
    await frame.getByRole("combobox", { name: "Message" }).waitFor();
    await inspect();
  } finally {
    reads = await frame.locator("body").evaluate(() => (globalThis as TestWindow).releaseStatus!());
  }
  assert.ok(reads > 0, "The verified panel must actually request Chrome status");
}

// Page timeouts don't cover promises returned by evaluate or server shutdown.
async function bounded<T>(stage: string, operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Extension embed timed out: ${stage}`)), 10_000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The whole fixture is one Vitest command, so a hosted timeout names no line.
 * Name the step and keep Playwright's message and call log, without URLs
 * (ports, extension ids), local paths or request data.
 */
function describeEmbedFailure(step: string, totalMs: number, stepMs: number, error: unknown, facts?: string): string {
  const detail = (error instanceof Error ? error.message : String(error))
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"`)]*/giu, "<url>")
    .replace(/(?:\/[\w.@+-]+){2,}\/?/gu, "<path>")
    .split("\n").slice(0, 8).join("\n").slice(0, 800);
  return `Extension embed failed at "${step}" (${String(stepMs)}ms in step, ${String(totalMs)}ms total${facts ? `; ${facts}` : ""}): ${detail}`;
}

/** A small PNG of a fictional "Save" button, drawn in the extension page. */
const PICK_SCRIPT = `async ({ consoleOrigin }) => {
  const canvas = new OffscreenCanvas(180, 56);
  const g = canvas.getContext("2d");
  g.fillStyle = "#f4f1ea"; g.fillRect(0, 0, 180, 56);
  g.fillStyle = "#2f6f4f"; g.beginPath(); g.roundRect(12, 10, 156, 36, 8); g.fill();
  g.fillStyle = "#ffffff"; g.font = "600 16px sans-serif"; g.fillText("Save changes", 40, 33);
  const screenshot = await canvas.convertToBlob({ type: "image/png" });
  const { threadId, sourceId } = window.__fromConsole.findLast((message) => message.type === "mono-agent/context");
  window.__postToConsole({
    target: { threadId, sourceId },
    type: "mono-agent/pick", version: 1, id: "pick-1",
    page: { url: "http://localhost:5173/settings/profile", title: "Profile settings — Example app" },
    element: { selector: "form#profile > button[type=submit]", text: "Save changes",
      html: '<button type="submit" class="primary">Save changes</button>', rect: { x: 640, y: 412, width: 156, height: 36 } },
    screenshot,
  });
  return consoleOrigin;
}`;

export interface ExtensionEmbedResult {
  readonly pinnedId: string;
  readonly frameBlockedForUnknownExtension: boolean;
  readonly embeddedAttachments: readonly string[];
  readonly sentAttachmentTypes: readonly string[];
  readonly messageTypes: readonly string[];
  readonly embedModeSurvivesReload: boolean;
  readonly proxyFramed: boolean;
  readonly freshShellAfterPolicyChange: boolean;
  readonly normalUnchanged: boolean;
}

export const checkExtensionEmbed: BrowserCommand<[]> = async (context) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  const { chromium } = await import("playwright");
  const { startWebServer } = await import(/* @vite-ignore */ new URL("../../dist/server.js", import.meta.url).href);
  const cache = new URL("../node_modules/.cache/", import.meta.url);
  await mkdir(cache, { recursive: true });
  const root = await mkdtemp(new URL("extension-embed-", cache).pathname);
  const shots = process.env.VITE_EXTENSION_EMBED_SHOTS;
  if (shots) await mkdir(shots, { recursive: true });
  assert.equal(chromeExtensionIdFromManifestKey(CHROME_EXTENSION_MANIFEST_KEY), CHROME_EXTENSION_ID);
  const devKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const devId = chromeExtensionIdFromManifestKey(devKey);
  const pinnedDir = join(root, "extension-pinned");
  const devDir = join(root, "extension-dev");
  await writeExtension(pinnedDir, "mono-agent for Chrome (fixture)", CHROME_EXTENSION_MANIFEST_KEY);
  await writeExtension(devDir, "mono-agent for Chrome (development fixture)", devKey);

  const turns: Record<string, unknown>[] = [];
  const fetchImpl = async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.pathname === "/v1/info") return Response.json({ schema: 1, label: "Alpha Agent", model: "fixture/olive", capabilities: { attachments: true } });
    if (url.pathname === "/v1/turns") {
      turns.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response([
        JSON.stringify({ kind: "append", delta: "Noted the picked button." }),
        JSON.stringify({ kind: "finish", finalText: "Noted the picked button." }),
        "",
      ].join("\n"), { headers: { "content-type": "application/x-ndjson" } });
    }
    return new Response(null, { status: 404 });
  };
  const agent = {
    baseUrl: "http://127.0.0.1:44011",
    source: { schema: "agent-runtime.trace-source.v1", sourceId: "alpha", label: "Alpha Agent",
      artifactDir: join(root, "alpha"), pid: process.pid, status: "running", health: "running",
      startedAt: "2030-01-02T12:00:00Z", updatedAt: "2030-01-02T12:00:00Z", warnings: [] },
  };
  type Handle = { port: number; stop(): Promise<void> };
  const port = await freePort();
  const start = async (env: Record<string, string>): Promise<Handle> => await startWebServer({
    port, host: "127.0.0.1", name: "Example Console", stateDir: join(root, "state"), voice: false, env,
    staticDir: new URL("../dist/", import.meta.url).pathname, discoveryIntervalMs: 0, purgeIntervalMs: 0,
    discoverImpl: async () => [agent], fetchImpl,
  });
  const base = `http://127.0.0.1:${String(port)}`;
  let server: Handle | undefined = await start({});
  const browser = await chromium.launchPersistentContext(join(root, "profile"), {
    channel: "chromium", headless: true, viewport: { width: 400, height: 800 }, deviceScaleFactor: 1,
    colorScheme: "light", reducedMotion: "reduce",
    // A Chromium build other than the one this Playwright pins (as chrome-extension-browser-command.ts), when only that one is installed.
    ...(process.env.CHROME_EXTENSION_E2E_CHROMIUM === undefined ? {} : { executablePath: process.env.CHROME_EXTENSION_E2E_CHROMIUM }),
    args: [`--disable-extensions-except=${pinnedDir},${devDir}`, `--load-extension=${pinnedDir},${devDir}`],
  });
  browser.setDefaultTimeout(10_000);
  const plain = await chromium.launch();
  const started = Date.now();
  let step = "create the fixture conversation";
  let stepStarted = started;
  let stepFacts: (() => string) | undefined;
  const enter = (name: string, facts?: () => string): void => {
    step = name;
    stepStarted = Date.now();
    stepFacts = facts;
  };
  try {
    const created = await fetch(`${base}/api/v1/threads`, { method: "POST", signal: AbortSignal.timeout(10_000), headers: { "content-type": "application/json" },
      body: JSON.stringify({ sourceId: "alpha" }) });
    assert.equal(created.status, 201);

    // 1. Normal console, phone and desktop: no embed marker, URL untouched,
    //    shell headers carry the extension-only frame-ancestors.
    let normalUnchanged = true;
    for (const [width, height] of [[390, 844], [1440, 900]] as const) {
      enter(`normal console at ${String(width)}x${String(height)}`);
      const normal = await plain.newContext({ viewport: { width, height }, deviceScaleFactor: 1, isMobile: width < 600, hasTouch: width < 600, colorScheme: "light", reducedMotion: "reduce" });
      const tab = await normal.newPage();
      tab.setDefaultTimeout(10_000);
      const response = await tab.goto(base);
      assert.equal(response?.headers()["x-frame-options"], undefined);
      assert.match(response?.headers()["content-security-policy"] ?? "", new RegExp(`frame-ancestors chrome-extension://${CHROME_EXTENSION_ID}$`, "u"));
      await tab.getByRole("button", { name: /^Alpha Agent, online/u }).first().waitFor();
      if (width >= 600) {
        await tab.getByRole("button", { name: "Open New conversation" }).click()
          .catch(async (error: unknown) => { throw new Error(`No conversation row: ${await tab.locator("body").ariaSnapshot()}`, { cause: error }); });
      }
      normalUnchanged &&= await tab.evaluate('document.documentElement.dataset.embed === undefined && !location.search.includes("embed")') === true;
      if (shots) await tab.screenshot({ path: join(shots, `normal-console-${String(width)}x${String(height)}.png`), animations: "disabled" });
      await normal.close();
    }

    // 2. An extension the server does not name cannot frame the console.
    enter("unknown extension is refused a frame");
    const stranger = await browser.newPage();
    const [violation] = await Promise.all([
      stranger.waitForEvent("console", (message) => message.text().includes("frame-ancestors")),
      stranger.goto(`chrome-extension://${devId}/sidepanel.html?console=${encodeURIComponent(base)}`),
    ]);
    const strangerChild = stranger.frames().find((frame) => frame !== stranger.mainFrame());
    const strangerHref = await strangerChild?.evaluate("location.href").catch(() => "unreachable") as string | undefined;
    const frameBlockedForUnknownExtension = violation.text().includes("frame-ancestors chrome-extension://")
      && strangerHref?.startsWith("chrome-error://") === true;
    await stranger.close();

    // 3. The pinned extension frames it; a pick becomes two attachments that upload and send.
    const panel = await browser.newPage();
    const panelUrl = `chrome-extension://${CHROME_EXTENSION_ID}/sidepanel.html?console=${encodeURIComponent(base)}`;
    const frame = panel.frameLocator("#console");
    const send = frame.getByRole("button", { name: "Send message" });
    enter("pinned panel loads with a held Chrome status");
    await withPendingPanelStatus(panel, base, panelUrl, async () => {
      const input = frame.getByRole("combobox", { name: "Message" });
      await typeComposerLine(input, "Review this page");
      // A slow status read must never gate Send.
      assert.equal(await send.isEnabled(), true);
      assert.equal(await readComposerLine(input), "Review this page");
      assert.equal(turns.length, 0);
    });
    const consoleFrame = await (await panel.locator("#console").elementHandle())?.contentFrame();
    if (!consoleFrame) throw new Error("The side panel has no console frame");
    // A function predicate, not a string: extension pages forbid eval.
    enter("console announces its context");
    await panel.waitForFunction(() => (globalThis as unknown as { __fromConsole: { type: string; threadId?: unknown }[] }).__fromConsole
      .some((message) => message.type === "mono-agent/context" && typeof message.threadId === "string"));
    enter("pick screenshot and post");
    await bounded("pick screenshot and post", panel.evaluate(`(${PICK_SCRIPT})({ consoleOrigin: ${JSON.stringify(base)} })`));
    enter("picked attachments upload");
    const chips = frame.locator(".composer-attachments .attachment-chip");
    await chips.nth(1).waitFor();
    // Upload progress is part of each chip's accessible name until it completes.
    // (Locators, not string predicates: the console's CSP forbids eval.)
    await frame.locator('.composer-attachments .attachment-chip[aria-label="image attachment"]').waitFor();
    await frame.locator('.composer-attachments .attachment-chip[aria-label="document attachment"]').waitFor();
    const embeddedAttachments = await chips.locator(".attachment-name").allInnerTexts();
    enter("type the draft beside the picks");
    await typeComposerLine(frame.getByRole("combobox", { name: "Message" }), "The save button overlaps the footer on narrow screens.");
    if (shots) await panel.screenshot({ path: join(shots, "sidepanel-400x800-picked-element.png"), animations: "disabled" });
    const embeddedAfterRoute = await consoleFrame.evaluate('document.documentElement.dataset.embed === "sidepanel"') === true;
    // The MCP App proxy is framed by the console, which is framed by the extension.
    enter("MCP App proxy frame loads");
    const proxyFramed = await bounded("MCP proxy frame load", consoleFrame.evaluate(`(async () => {
      const doc = document;
      const proxy = doc.createElement("iframe");
      proxy.src = "/api/v1/mcp-app-proxy";
      const loaded = new Promise((resolve) => proxy.addEventListener("load", resolve, { once: true }));
      doc.body.append(proxy);
      await loaded;
      try { return proxy.contentWindow.location.pathname === "/api/v1/mcp-app-proxy"; } catch { return false; } finally { proxy.remove(); }
    })()`)) === true;
    // A verified panel alone isn't enough: this extension has no relay and
    // this older operator has no browser support. The pick stays an ordinary draft.
    enter("tools menu before send");
    await frame.getByRole("button", { name: "Add files and tools" }).click();
    const upload = frame.getByRole("menuitem", { name: "Upload files" });
    await upload.waitFor();
    const choice = frame.getByRole("menuitem", { name: "Agent access" });
    assert.equal(await choice.count(), 0);
    assert.equal(turns.length, 0);
    assert.equal(await chips.count(), 2);
    await upload.press("Escape");
    await upload.waitFor({ state: "hidden" });
    // Both waits settle before reporting, so a failure says whether Send was
    // clicked and whether the submission left the console or was answered.
    const isSubmission = (item: Request | Response): boolean => item.url().endsWith("/composer-submissions");
    const submissions = { requests: 0, responses: 0, failed: 0 };
    let sendClick = "pending";
    panel.on("request", item => { if (isSubmission(item)) submissions.requests++; });
    panel.on("response", item => { if (isSubmission(item)) submissions.responses++; });
    panel.on("requestfailed", item => { if (isSubmission(item)) submissions.failed++; });
    enter("send the picked draft once", () => `Send click ${sendClick}; submission requests ${String(submissions.requests)}, responses ${String(submissions.responses)}, failed ${String(submissions.failed)}`);
    const [answered, clicked] = await Promise.allSettled([
      panel.waitForResponse(isSubmission),
      send.click().then(() => { sendClick = "done"; }, (error: unknown) => { sendClick = "failed"; throw error; }),
    ]);
    if (clicked.status === "rejected") throw clicked.reason;
    if (answered.status === "rejected") throw answered.reason;
    const submitted = answered.value;
    assert.equal(submitted.request().postDataJSON().browserMode, "off");
    assert.equal(submitted.request().headers()["x-mono-browser-instance"], undefined);
    enter("agent reply and sent image");
    await frame.getByRole("main").getByText("Noted the picked button.").waitFor();
    assert.equal(turns.length, 1);
    assert.equal(turns[0]?.browserIntent, undefined);
    assert.equal(turns[0]?.agentEntry, undefined);
    const sentImage = frame.locator("main img").first();
    await sentImage.waitFor();
    await bounded("sent attachment decode", sentImage.evaluate((node) => (node as unknown as { decode(): Promise<void> }).decode()));
    const sent = turns.at(-1)?.attachments as readonly { readonly mimeType?: string; readonly contentType?: string }[] | undefined;
    const sentAttachmentTypes = (sent ?? []).map((attachment) => attachment.mimeType ?? attachment.contentType ?? "unknown");
    const messageTypes = [...new Set(await panel.evaluate('window.__fromConsole.map((message) => message.type)') as string[])];
    if (shots) await panel.screenshot({ path: join(shots, "sidepanel-400x800-sent.png"), animations: "disabled" });
    enter("console frame reload");
    // Route writes drop the query. Finish this same-document navigation before
    // listening so it can't satisfy the reload check for the new document.
    await consoleFrame.evaluate('history.replaceState(history.state, "", "/")');
    await Promise.all([
      panel.waitForEvent("framenavigated", (navigated) => navigated === consoleFrame),
      consoleFrame.evaluate("location.reload()"),
    ]);
    await consoleFrame.waitForLoadState("load");
    await frame.locator("#root > *").first().waitFor();
    // A cached conversation cannot supply a ready Chrome connection on reload.
    enter("tools menu after reload");
    await frame.getByRole("button", { name: "Add files and tools" }).click();
    await upload.waitFor();
    assert.equal(await choice.count(), 0);
    if (!embeddedAfterRoute) throw new Error("The framed console did not enter embed mode");
    const embedModeSurvivesReload = embeddedAfterRoute
      && await consoleFrame.evaluate('document.documentElement.dataset.embed === "sidepanel" && !location.search.includes("embed")') === true;
    await panel.close();

    // 4. The worker precached the shell while the server named only the pinned
    //    extension. After a restart that also allows the development id, the
    //    embedded navigation still reaches the fresh shell instead of replaying
    //    the precached policy.
    enter("service worker answers a normal reload");
    const tab = await browser.newPage();
    await tab.goto(base);
    await bounded("service worker readiness", tab.evaluate("navigator.serviceWorker.ready.then(() => true)"));
    const replayed = await tab.reload();
    assert.equal(replayed?.fromServiceWorker(), true, "A normal reload is answered by the service worker");
    await tab.close();
    enter("server restart with another extension allowed");
    await bounded("server stop before policy change", server.stop());
    server = await start({ MONO_AGENT_WEB_EXTENSION_IDS: devId });
    const dev = await browser.newPage();
    const isShell = (item: Request | Response): boolean => item.url().startsWith(`${base}/?embed=sidepanel`);
    const shells = { requests: 0, responses: 0, fromWorker: 0, failed: 0 };
    let panelLoad = "pending";
    dev.on("request", item => { if (isShell(item)) shells.requests++; });
    dev.on("response", item => { if (isShell(item)) { shells.responses++; if (item.fromServiceWorker()) shells.fromWorker++; } });
    dev.on("requestfailed", item => { if (isShell(item)) shells.failed++; });
    enter("fresh shell after policy change", () => `panel load ${panelLoad}; embedded shell requests ${String(shells.requests)}, responses ${String(shells.responses)} (${String(shells.fromWorker)} from the worker), failed ${String(shells.failed)}`);
    const [shellAnswered, panelLoaded] = await Promise.allSettled([
      dev.waitForResponse(isShell),
      dev.goto(`chrome-extension://${devId}/sidepanel.html?console=${encodeURIComponent(base)}`)
        .then(() => { panelLoad = "done"; }, (error: unknown) => { panelLoad = "failed"; throw error; }),
    ]);
    if (panelLoaded.status === "rejected") throw panelLoaded.reason;
    if (shellAnswered.status === "rejected") throw shellAnswered.reason;
    const shellResponse = shellAnswered.value;
    await dev.frameLocator("#console").getByRole("button", { name: /^Alpha Agent, online/u }).first().waitFor();
    const freshShellAfterPolicyChange = !shellResponse.fromServiceWorker()
      && (shellResponse.headers()["content-security-policy"] ?? "").includes(`chrome-extension://${devId}`);
    await dev.close();

    return {
      pinnedId: CHROME_EXTENSION_ID,
      frameBlockedForUnknownExtension,
      embeddedAttachments,
      sentAttachmentTypes,
      messageTypes,
      embedModeSurvivesReload,
      proxyFramed,
      freshShellAfterPolicyChange,
      normalUnchanged,
    } satisfies ExtensionEmbedResult;
  } catch (error) {
    const now = Date.now();
    throw new Error(describeEmbedFailure(step, now - started, now - stepStarted, error, stepFacts?.()));
  } finally {
    await bounded("fixture teardown", Promise.all([browser.close(), plain.close(), server?.stop()]));
    await rm(root, { recursive: true, force: true });
  }
};
