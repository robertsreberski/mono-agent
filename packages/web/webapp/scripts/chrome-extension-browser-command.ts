/// <reference types="@vitest/browser/providers/playwright" />

import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, request as httpRequest, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";
import type { BrowserContext, FrameLocator, Page, Route, Worker } from "playwright";
import type { BrowserCommand } from "vitest/node";
import { withPendingPanelStatus } from "./extension-embed-browser-command";
import { CHROME_EXTENSION_ID, chromeExtensionIdFromManifestKey } from "../../src/browser-extension.js";

/**
 * "mono-agent for Chrome" end to end: the BUILT extension (packages/web
 * extension/dist) loaded unpacked into headless Chromium with a throwaway
 * profile, the built console server and shell, a fictional agent behind a
 * fake operator endpoint, and an agent driver on the relay's real endpoint:
 * the unchanged agent-browser CLI when one is installed (AGENT_BROWSER_BIN or
 * PATH), else a small scripted CDP client that speaks the same sequence.
 *
 * `chrome.sidePanel.open()` needs a user gesture, so the side panel document
 * is opened as an extension tab: same origin, same document, same iframe.
 * Group edits that a user makes by dragging are made with `chrome.tabs.group`
 * from the extension's worker, which fires the same events.
 */

const ID = CHROME_EXTENSION_ID;

// The callbacks passed to `worker.evaluate` run in the extension's service worker.
// Page callbacks run in the page; this config is type-checked without the DOM.
/* eslint-disable @typescript-eslint/no-explicit-any */
declare const chrome: any;
declare const document: any;
declare const window: any;
declare const MutationObserver: any;
/* eslint-enable @typescript-eslint/no-explicit-any */
interface ChromeGroup { readonly id: number; readonly title?: string; readonly color: string }
interface ChromeTab { readonly id?: number; readonly url?: string }

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => typeof address === "object" && address !== null ? resolve(address.port) : reject(new Error("no port")));
    });
  });
}

async function until<T>(label: string, read: () => Promise<T | undefined | false>, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await read();
      if (value !== undefined && value !== false) return value;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${label}${last === undefined ? "" : `: ${String(last)}`}`);
}

/**
 * A fictional order page with a layout bug: the Save button is wider than its
 * card, which clips it, and a toast covers it. The card declares its source
 * the way react-dev-inspector does in a development build; the form carries a
 * prefilled name, a hidden token and a link with a token, none of which may
 * reach a pick.
 */
const LAYOUT_PAGE = `<!doctype html><html><head><title>Example order · layout</title>
<style>body{font:16px system-ui,sans-serif;margin:0;background:#f7f7f5;color:#222}main{max-width:720px;margin:48px auto;padding:32px;background:#fff;border-radius:12px}
.card{display:flex;gap:12px;align-items:center;width:320px;padding:16px;border:1px solid #ddd;border-radius:10px;overflow:hidden;position:relative}
.card button{flex-shrink:0;width:340px;font:inherit;padding:10px 16px;border:0;border-radius:8px;background:#2f6f4f;color:#fff}
.toast{position:absolute;left:180px;top:12px;width:120px;padding:10px;background:#333;color:#fff;border-radius:8px;font-size:13px}
label{display:block;margin:16px 0 6px;font-weight:600}input{font:inherit;padding:8px 10px;width:300px;border:1px solid #bbb;border-radius:6px}</style></head>
<body><main><h1>Order summary</h1><p>A fictional order. Nothing here is real.</p>
<form id="order"><label for="buyer">Name on order</label><input id="buyer" name="buyer" value="Avery Example" autocomplete="off">
<input type="hidden" name="orderToken" value="tok_example_0123456789abcdef0123456789">
<section class="card" data-inspector-relative-path="src/components/OrderSummary.tsx" data-inspector-line="42" data-inspector-column="7">
<span class="label">Total 42.00</span><button type="button" id="save-order">Save order and continue</button><div class="toast">Saved draft</div></section>
<p><a id="receipt" href="/receipt?token=example-receipt-token&amp;format=pdf">Receipt</a></p></form></main></body></html>`;

/** Fixture "dev server" pages (fictional content). */
function fixtureSite(): Server {
  return createHttpServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0]!;
    const name = path.replace(/\W/gu, "") || "root";
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (path === "/layout") {
      res.end(LAYOUT_PAGE);
      return;
    }
    res.end(`<!doctype html><html><head><title>Example shop · ${name}</title>
<style>body{font:16px system-ui,sans-serif;margin:0;background:#f7f7f5;color:#222}main{max-width:720px;margin:48px auto;padding:32px;background:#fff;border-radius:12px;box-shadow:0 1px 4px rgba(0,0,0,.08)}
label{display:block;margin:16px 0 6px;font-weight:600}input{font:inherit;padding:8px 10px;width:320px;border:1px solid #bbb;border-radius:6px}
button{font:inherit;margin-top:16px;padding:9px 18px;border:0;border-radius:8px;background:#2f6f4f;color:#fff}.note{background:#555}</style></head>
<body><main><h1>Checkout · ${name}</h1><p>Two example plans for a fictional shop. Nothing here is real.</p>
<label for="name">Name on order</label><input id="name" autocomplete="off">
<div><button id="go" onclick="this.dataset.clicks = String(Number(this.dataset.clicks || 0) + 1); document.title = 'clicked ' + document.getElementById('name').value">Save changes</button>
<button id="note" class="note" data-testid="order-note" onclick="this.dataset.clicks = String(Number(this.dataset.clicks || 0) + 1)">Add a note</button></div>
<p><a id="help" href="/help" target="_blank">Shipping help</a></p>
</main></body></html>`);
  });
}

interface AgentResult { readonly ok: boolean; readonly data: unknown; readonly error: string }

interface AgentDriver {
  readonly kind: "agent-browser" | "cdp-script";
  run(command: string[]): Promise<AgentResult>;
  close(): Promise<void>;
}

function findAgentBrowser(): string | undefined {
  const configured = process.env.AGENT_BROWSER_BIN;
  if (configured !== undefined && configured.length > 0) return configured;
  for (const directory of (process.env.PATH ?? "").split(":")) {
    if (directory.length > 0 && existsSync(join(directory, "agent-browser"))) return join(directory, "agent-browser");
  }
  return undefined;
}

/** The unchanged agent-browser CLI, routed by environment alone (as PR C injects it). */
async function agentBrowserDriver(binary: string, root: string, endpoint: string, session: string): Promise<AgentDriver> {
  const home = join(root, "agent-browser-home");
  await mkdir(home, { recursive: true });
  // agent-browser's Unix socket path must stay under 104 bytes.
  const socketDir = await mkdtemp(join(existsSync("/tmp") ? "/tmp" : tmpdir(), "abx-"));
  const env = {
    PATH: process.env.PATH ?? "", HOME: home, AGENT_BROWSER_SOCKET_DIR: socketDir, AGENT_BROWSER_AUTO_CONNECT: "false",
    AGENT_BROWSER_RESTORE_SAVE: "never", AGENT_BROWSER_AUTOSAVE_INTERVAL_MS: "0", AGENT_BROWSER_IDLE_TIMEOUT_MS: "120000", NO_COLOR: "1",
    AGENT_BROWSER_CDP: endpoint, AGENT_BROWSER_SESSION: session,
  };
  const run = (command: string[]): Promise<AgentResult> => new Promise((resolve) => {
    execFile(binary, ["--namespace", "extsmoke", "--json", ...command], { timeout: 60_000, env }, (_error, stdout, stderr) => {
      try {
        const json = JSON.parse(String(stdout).trim().split("\n").at(-1) ?? "") as { success: boolean; data: unknown; error: string | null };
        resolve({ ok: json.success, data: json.data, error: json.error ?? "" });
      } catch {
        resolve({ ok: false, data: null, error: `${String(stdout)}${String(stderr)}`.slice(0, 2_000) });
      }
    });
  });
  return {
    kind: "agent-browser",
    run: async (command) => {
      // Normalize the few commands the test uses to agent-browser's spelling.
      const [verb, ...rest] = command;
      const mapped = verb === "title" ? ["get", "title"] : verb === "url" ? ["get", "url"] : verb === "tabs" ? ["tab", "list"] : command;
      const result = await run(mapped.length === 0 ? [verb!, ...rest] : mapped);
      return result;
    },
    close: async () => {
      await run(["close", "--all"]).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      await rm(socketDir, { recursive: true, force: true });
    },
  };
}

/**
 * Without agent-browser: the same CDP sequence agent-browser sends (spike
 * 02a), so CI exercises the relay and the extension end to end anyway.
 */
async function cdpScriptDriver(endpoint: string): Promise<AgentDriver> {
  let socket: WebSocket | undefined;
  let nextId = 1;
  const pending = new Map<number, (message: { result?: Record<string, unknown>; error?: { message: string } }) => void>();
  let page: string | undefined;
  let tabs: Array<{ targetId: string; url: string }> = [];
  const connect = async (): Promise<WebSocket> => {
    if (socket !== undefined && socket.readyState === WebSocket.OPEN) return socket;
    const opened = new WebSocket(endpoint);
    opened.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as { id?: number; method?: string; params?: Record<string, unknown> };
      if (message.id !== undefined) pending.get(message.id)?.(message as never);
    });
    await new Promise<void>((resolve, reject) => {
      opened.addEventListener("open", () => resolve(), { once: true });
      opened.addEventListener("error", () => reject(new Error("CDP connect failed")), { once: true });
    });
    socket = opened;
    page = undefined;
    await send("Target.setDiscoverTargets", { discover: true });
    const listed = await send("Target.getTargets");
    tabs = ((listed.targetInfos ?? []) as Array<{ targetId: string; url: string }>);
    if (tabs[0] !== undefined) await attach(tabs[0].targetId);
    else {
      // Nothing of its own is listed (a tab the user shared stays behind one): open a page, as agent-browser does.
      const created = await send("Target.createTarget", { url: "about:blank" });
      await attach(String(created.targetId));
    }
    return opened;
  };
  const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, (message) => {
      pending.delete(id);
      if (message.error !== undefined) reject(new Error(message.error.message));
      else resolve(message.result ?? {});
    });
    socket!.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }));
  });
  const attach = async (targetId: string): Promise<void> => {
    const attached = await send("Target.attachToTarget", { targetId, flatten: true });
    page = String(attached.sessionId);
    for (const method of ["Page.enable", "Runtime.enable"]) await send(method, {}, page);
  };
  const evaluate = async (expression: string): Promise<unknown> =>
    ((await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, page)).result as { value?: unknown } | undefined)?.value;
  const center = async (selector: string): Promise<{ x: number; y: number }> => await evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`) as { x: number; y: number };
  const run = async (command: string[], attempt = 0): Promise<AgentResult> => {
    try {
      await connect();
      await send("Browser.getVersion");
      const [verb, ...rest] = command;
      switch (verb) {
        case "open": {
          if (page === undefined) {
            const created = await send("Target.createTarget", { url: "about:blank" });
            await attach(String(created.targetId));
          }
          await send("Page.navigate", { url: rest[0] }, page);
          await new Promise((resolve) => setTimeout(resolve, 500));
          return { ok: true, data: { title: await evaluate("document.title") }, error: "" };
        }
        case "fill": {
          await evaluate(`document.querySelector(${JSON.stringify(rest[0])}).focus()`);
          await send("Input.insertText", { text: rest[1] }, page);
          return { ok: true, data: {}, error: "" };
        }
        case "click": {
          const point = await center(rest[0]!);
          for (const type of ["mousePressed", "mouseReleased"]) {
            await send("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, button: "left", clickCount: 1 }, page);
          }
          return { ok: true, data: {}, error: "" };
        }
        case "title":
          return { ok: true, data: { title: await evaluate("document.title") }, error: "" };
        case "url":
          return { ok: true, data: { url: await evaluate("location.href") }, error: "" };
        case "tabs": {
          const listed = await send("Target.getTargets");
          tabs = (listed.targetInfos ?? []) as Array<{ targetId: string; url: string }>;
          return { ok: true, data: { tabs: tabs.map((tab, index) => ({ url: tab.url, active: index === 0 })) }, error: "" };
        }
        case "tab": {
          // `tab t2`: switch to the second listed tab, as agent-browser does (Page.bringToFront).
          const chosen = tabs[Number(String(rest[0]).replace(/^t/u, "")) - 1];
          if (chosen === undefined) return { ok: false, data: null, error: `no tab ${String(rest[0])}` };
          await attach(chosen.targetId);
          await send("Page.bringToFront", {}, page);
          return { ok: true, data: {}, error: "" };
        }
        default:
          return { ok: false, data: null, error: `unsupported ${String(verb)}` };
      }
    } catch (error) {
      // agent-browser reconnects on a refused liveness probe; so does this client.
      if (String(error).includes("Shared Chrome tabs changed") && attempt < 3) {
        socket?.close();
        socket = undefined;
        return await run(command, attempt + 1);
      }
      return { ok: false, data: null, error: String(error instanceof Error ? error.message : error) };
    }
  };
  return { kind: "cdp-script", run, close: async () => { socket?.close(); } };
}

/** The content script's state, read in its isolated world over CDP. */
async function contentState(page: Page): Promise<{ overlay: { owned: boolean; driver: string | null }; shown: string[]; reported: number } | null> {
  const session = await page.context().newCDPSession(page);
  try {
    const contexts: Array<{ id: number; name: string; auxData?: { type?: string } }> = [];
    session.on("Runtime.executionContextCreated", (event: { context: { id: number; name: string; auxData?: { type?: string } } }) => { contexts.push(event.context); });
    await session.send("Runtime.enable");
    const isolated = contexts.find((item) => item.auxData?.type === "isolated" && item.name === "mono-agent for Chrome");
    if (isolated === undefined) return null;
    const evaluated = await session.send("Runtime.evaluate", { expression: "JSON.stringify(window.__monoAgentContent?.state() ?? null)", contextId: isolated.id, returnByValue: true });
    return JSON.parse(String((evaluated as { result: { value?: string } }).result.value ?? "null"));
  } finally {
    await session.detach().catch(() => undefined);
  }
}

// A background iframe can still have the previous viewport after a resize.
// Keep the full Send bounds check and report only numeric layout data on failure.
async function checkPanelSend(panel: Page, name: string) {
  const send = panel.frameLocator("#console").getByRole("button", { name: "Send message", exact: true });
  let last: unknown;
  try {
    await until(`Send fits in ${name}`, async () => {
      const visible = await panel.locator("#console").boundingBox({ timeout: 3000 });
      if (!visible) return false;
      const layout = await send.evaluate((node: any, bounds) => {
        const rect = node.getBoundingClientRect();
        const shellNode = document.querySelector(".app-shell");
        const shell = shellNode.getBoundingClientRect();
        const scroll = [document.documentElement.scrollWidth, document.documentElement.scrollHeight];
        const chatTop = node.closest(".thread-viewport").getBoundingClientRect().top;
        const chip = document.querySelector(".browser-indicator").getBoundingClientRect();
        const files = document.querySelector(".composer-attachments").getBoundingClientRect();
        const fits = Math.abs(bounds.width - window.innerWidth) < 1 && Math.abs(bounds.height - window.innerHeight) < 1
          && shell.top === 0 && shell.bottom === window.innerHeight && scroll[0] <= window.innerWidth && scroll[1] <= window.innerHeight
          && chip.top >= chatTop && chip.bottom <= files.top && chip.left >= 0 && chip.right <= window.innerWidth
          && rect.width > 0 && rect.left >= 0 && rect.right <= window.innerWidth && rect.top >= 0 && rect.bottom <= window.innerHeight;
        // Anything outside the shell that reaches past the frame: element kind, position and edges only.
        const outside = Array.from(document.body.querySelectorAll("*")).filter((item: any) => !shellNode.contains(item) && !item.contains(shellNode))
          .map((item: any) => ({ item, box: item.getBoundingClientRect(), position: window.getComputedStyle(item).position as string }))
          .filter(({ box, position }) => position !== "fixed" && (box.bottom > window.innerHeight || box.right > window.innerWidth))
          .slice(0, 5).map(({ item, box, position }) => ({ tag: item.tagName.toLowerCase(), position, closed: item.closest("[data-closed]") !== null,
            top: box.top, bottom: box.bottom, right: box.right }));
        return { fits, bounds, viewport: [window.innerWidth, window.innerHeight], shell: shell.toJSON(), scroll, send: rect.toJSON(),
          chatTop, chip: chip.toJSON(), files: files.toJSON(), outside };
      }, visible, { timeout: 3000 });
      last = layout;
      return layout.fits;
    }, 3000);
  } catch (error) {
    throw new Error(`${String(error)}; last layout: ${JSON.stringify(last ?? null)}`, { cause: error });
  }
}

/** A synthetic disconnected relay for exactly `run`, in one console document.
 * Every status read in the interval (any consumer, retries, aborted reads)
 * gets the disconnected body, and genuine `browser.changed` pushes are held
 * back, so nothing can replace the state under inspection. Afterwards the
 * route is removed and held pushes are delivered in order, also on failure. */
async function withDisconnectedStatus<T>(page: Page, view: Page | FrameLocator, run: (reads: () => number) => Promise<T>): Promise<T> {
  let reads = 0;
  const disconnected = async (route: Route) => {
    reads += 1;
    try {
      await route.fulfill({ json: { connected: false, extension: null, groups: [], handoffs: [] } });
    } catch (error) {
      // Only a cancelled Chromium read has nothing left to answer.
      if (route.request().failure()?.errorText !== "net::ERR_ABORTED") throw error;
    }
  };
  // The console store relays each SSE `browser.changed` with
  // `window.dispatchEvent` (shared-chrome.ts BROWSER_CHANGED_EVENT). Hold those
  // at the dispatch itself: a window listener cannot run before listeners
  // that consumers registered earlier.
  const release = await view.locator("body").evaluateHandle(() => {
    const type = "mono-agent:browser-changed";
    const held: unknown[] = [];
    const native = window.dispatchEvent;
    window.dispatchEvent = (event: any) => {
      if (event.type !== type) return native.call(window, event);
      held.push(event);
      return true;
    };
    return () => {
      delete window.dispatchEvent;
      for (const event of held.splice(0)) window.dispatchEvent(event);
    };
  });
  let settled = false;
  try {
    await page.route("**/api/v1/browser/status", disconnected);
    const result = await run(() => reads);
    settled = true;
    return result;
  } finally {
    await page.unroute("**/api/v1/browser/status", disconnected);
    // Keep the original failure if the document itself is already gone.
    const delivered = release.evaluate((deliver: () => void) => deliver());
    await (settled ? delivered : delivered.catch(() => undefined));
    await release.dispose().catch(() => undefined);
  }
}

/** Real unpacked panel, production handshake, embedded composer and server.
 * Only the second content PUT is intercepted, to exercise rollback. */
async function checkNotesPanel(panel: Page, page: Page, shots?: string) {
  const entry = panel.locator("#design-notes");
  const tray = panel.locator("#notes-panel");
  const frame = panel.frameLocator("#console");
  const frameBody = frame.locator("body");
  const chips = await frame.locator(".attachment-chip").count();
  const uploads: string[] = [];
  const onUpload = (req: { method(): string; url(): string }) => {
    if (["POST", "PUT"].includes(req.method()) && req.url().includes("/uploads")) uploads.push(req.method());
  };
  panel.on("request", onUpload);
  const message = frame.getByRole("combobox", { name: "Message" });
  await message.fill("Check the heading");
  await page.bringToFront();
  await entry.waitFor();
  await panel.setViewportSize({ width: 320, height: 720 });
  await panel.emulateMedia({ colorScheme: "light" });
  const button = (name: string) => tray.getByRole("button", { name, exact: true });
  const mark = async (target: string, image: boolean) => {
    const check = tray.getByRole("checkbox");
    assert.equal(await check.isChecked(), false);
    if (image) await check.check();
    await button("Mark element").click();
    await tray.getByText("Choose an element").waitFor();
    await page.click(target);
  };
  const snapshot = async (name: string) => {
    await tray.locator('[aria-busy="true"]').first().waitFor({ state: "hidden" });
    assert.ok(await tray.evaluate((node: any) => {
      const frame = document.querySelector("#console").getBoundingClientRect();
      return document.documentElement.scrollWidth <= window.innerWidth && node.scrollWidth <= node.clientWidth
        && node.getBoundingClientRect().bottom <= frame.top && frame.height >= 268 && frame.bottom <= window.innerHeight + 1;
    }), `notes layout: ${name}`);
    await checkPanelSend(panel, name);
    if (shots) {
      // A background extension tab can still have the previous iframe
      // surface composited for one frame after a theme/viewport change.
      await panel.screenshot({ animations: "disabled" });
      await panel.waitForTimeout(150);
      await panel.screenshot({ path: join(shots, `synthetic-notes-${name}.png`), animations: "disabled" });
    }
  };
  await entry.click();
  await button("Mark element").waitFor();
  await snapshot("start-320");
  await page.evaluate(() => { document.querySelector("h1").style.width = "fit-content"; });
  await mark("h1", true);
  const comment = tray.getByRole("textbox");
  await comment.fill("Align the heading with the fields below.");
  await button("Draw").waitFor();
  await snapshot("edit-320");
  await button("Draw").click();
  const canvas = tray.locator("canvas");
  await tray.getByText("0 of 64 strokes").waitFor();
  const box = (await canvas.boundingBox())!;
  await panel.mouse.move(box.x + box.width * 0.1, box.y + box.height * 0.8);
  await panel.mouse.down();
  await panel.mouse.move(box.x + box.width * 0.56, box.y + box.height * 0.72, { steps: 12 });
  await panel.mouse.up();
  await tray.getByText("1 of 64 strokes").waitFor();
  await button("Undo").click();
  await tray.getByText("0 of 64 strokes").waitFor();
  await canvas.focus();
  for (const key of ["Shift+ArrowLeft", "Shift+ArrowDown", "Shift+ArrowDown", "Space", "Shift+ArrowLeft", "Shift+ArrowLeft", "Shift+ArrowLeft", "Space"]) {
    await panel.keyboard.press(key);
  }
  await tray.getByText("1 of 64 strokes").waitFor();
  await snapshot("draw-320");
  await panel.keyboard.press("Space");
  await panel.keyboard.press("ArrowUp");
  await panel.keyboard.press("Escape");
  await tray.getByText("1 of 64 strokes").waitFor();
  await button("Done").click();
  await mark("#buyer", true);
  await tray.getByLabel("Comment for note 2").fill("Give the name field a clearer label.");
  assert.equal(await button("Draw").count(), 0);
  await snapshot("omitted-320");
  await mark("#receipt", false);
  await tray.getByLabel("Comment for note 3").fill("Make the receipt link easier to find.");
  if (shots) await page.screenshot({ path: join(shots, "synthetic-notes-page.png") });
  await button("Delete note 3").click();
  await button("Delete").click();
  await button("Edit note 1").click();
  await comment.fill("Align the heading with the name field.");
  await button("Review").click();
  await button("Back to edit").waitFor();
  await until("the reviewed PNG", () => button("Add to message").isEnabled());
  const markdown = await tray.locator("pre").textContent();
  assert.match(markdown!, /## Note 1[\s\S]*Align the heading[\s\S]*-1\.png[\s\S]*## Note 2[\s\S]*Untrusted/u);
  assert.doesNotMatch(markdown!, /## Note 3|receipt link easier|-2\.png/u);
  await snapshot("review-320");
  const annotated = () => tray.locator("canvas").evaluate((node: any) => {
    const data = node.getContext("2d").getImageData(0, 0, node.width, node.height).data;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] > 170 && data[i + 1] < 60 && data[i + 2] < 100) return true;
    }
    return false;
  });
  assert.ok(await annotated(), "review decodes the annotated PNG");
  await tray.locator("summary").click();
  await tray.locator("pre").evaluate((node: any) => node.scrollIntoView({ block: "start" }));
  await snapshot("markdown-320");
  await panel.setViewportSize({ width: 360, height: 800 });
  await panel.emulateMedia({ colorScheme: "dark" });
  await button("Back to edit").click();
  await snapshot("edit-dark-360");
  await button("Draw").click();
  await tray.getByText("1 of 64 strokes").waitFor();
  await snapshot("draw-dark-360");
  await button("Undo").click();
  await button("Cancel").click();
  await entry.click();
  assert.equal(await tray.isVisible(), false);
  await entry.click();
  await button("Resume").click();
  await button("Review").click();
  await button("Back to edit").waitFor();
  await snapshot("review-dark-360");
  assert.ok(await annotated(), "cancelled edits never replace the saved drawing");
  await panel.bringToFront();
  await tray.getByText("Notes paused").waitFor();
  assert.equal(await tray.locator("canvas, textarea, pre").count(), 0);
  await until("the active tab change to disable Resume", () => button("Resume").isDisabled());
  await snapshot("paused-dark-360");
  await page.bringToFront();
  await button("Resume").click();
  await button("Edit note 1").click();
  assert.equal(await comment.inputValue(), "Align the heading with the name field.");
  await panel.setViewportSize({ width: 320, height: 540 });
  await snapshot("short-dark-320");
  await tray.evaluate((node: any) => { node.scrollTop = node.scrollHeight; });
  await snapshot("short-actions-dark-320");
  await panel.setViewportSize({ width: 360, height: 800 });
  await snapshot("restored-dark-360");
  await button("Review").click();
  await button("Back to edit").waitFor().catch(async error => {
    throw new Error(`${error}; review step: ${await tray.locator("h2").textContent()}`);
  });
  await snapshot("add-dark-360");
  const reviewed = await tray.locator("pre").textContent();
  const reviewedPixels = await tray.locator("canvas").evaluate((node: any) => node.toDataURL());
  const puts: string[] = [];
  assert.equal(uploads.length, 0);
  await panel.route("**/api/v1/uploads/*/content", async route => {
    if (route.request().method() === "PUT") {
      puts.push(route.request().url());
      if (puts.length === 2) return await route.fulfill({ status: 503, body: "Synthetic upload failure" });
    }
    await route.continue();
  });
  await button("Add to message").click();
  await button("Try again").waitFor().catch(async error => {
    throw new Error(`${error}; adding step: ${await tray.locator("h2").textContent()}, PUTs: ${puts.length}`);
  });
  await snapshot("retry-dark-360");
  assert.equal(puts.length, 2);
  assert.equal(await frame.locator(".attachment-chip").count(), chips);
  assert.equal(await message.inputValue(), "Check the heading");
  assert.equal(await tray.locator("pre").textContent(), reviewed);
  await button("Try again").click();
  await panel.locator("#notes-result").filter({ hasText: /Added to message/ }).waitFor();
  await tray.waitFor({ state: "hidden" });
  assert.equal(puts.length, 4);
  assert.equal(new Set(puts).size, 4);
  assert.equal(await (await fetch(puts[2]!)).text(), reviewed);
  assert.equal(await frameBody.evaluate(async (_node, url) => {
    const image = await window.createImageBitmap(await (await window.fetch(url)).blob());
    const canvas = document.createElement("canvas");
    canvas.width = image.width; canvas.height = image.height;
    canvas.getContext("2d").drawImage(image, 0, 0);
    image.close();
    return canvas.toDataURL();
  }, puts[3]!), reviewedPixels);
  await panel.unroute("**/api/v1/uploads/*/content");
  const names = frame.locator(".composer-attachments .attachment-name");
  await until("the whole design brief", async () => await names.count() === chips + 2);
  await until("the new chips in the visible strip", () => names.last().evaluate((node: any) => {
    const rect = node.getBoundingClientRect();
    const strip = node.closest(".composer-attachments").getBoundingClientRect();
    return rect.top >= strip.top && rect.bottom <= strip.bottom + 1;
  }));
  assert.match((await names.allTextContents()).slice(-2).join(" "), /^design-notes-([a-f0-9]{12})\.md design-notes-\1-1\.png$/u);
  assert.equal(await message.inputValue(), "Check the heading");
  if (shots) {
    await panel.screenshot({ animations: "disabled" });
    await panel.waitForTimeout(150);
    await panel.screenshot({ path: join(shots, "synthetic-notes-added-dark-360.png"), animations: "disabled" });
  }
  uploads.length = 0;
  await entry.click();
  await mark("h1", true);
  await button("Remove image").click();
  await button("Discard all").click();
  await button("Discard").click();
  await tray.waitFor({ state: "hidden" });
  assert.equal(await frame.locator(".attachment-chip").count(), chips + 2);
  assert.equal(uploads.length, 0);
  await panel.setViewportSize({ width: 360, height: 800 });
  await entry.click();
  await mark("h1", false);
  await comment.fill("This mark must be cleared on navigation.");
  await page.evaluate(() => window.history.replaceState({}, "", window.location.href));
  await tray.getByText(/Notes cleared/).waitFor();
  await snapshot("cleared-dark-360");
  assert.equal(await tray.locator("textarea, canvas, pre").count(), 0);
  await button("Dismiss").click();
  assert.equal(uploads.length, 0);
  panel.off("request", onUpload);
  await page.evaluate(() => { document.querySelector("h1").style.width = ""; });
  await panel.emulateMedia({ colorScheme: "light" });
  return { count: chips + 2, ids: puts.slice(-2).map(url => new URL(url).pathname.split("/").at(-2)) };
}

/** Drive the private panel protocol from the actual extension document, not
 * the page. No test hooks in the worker, content script or shipped panel. */
async function checkPageLease(panel: Page, page: Page, tabId: number, consoleOrigin: string, threadId: string, agent: AgentDriver, shots?: string) {
  const context = { consoleOrigin, consoleGeneration: 1, sourceId: "example", threadId, title: "Example", shareable: true,
    notes: { peer: "fixture-peer", token: "fixture-selection" } };
  // The worker serves a panel only after a handshake naming its build (extension/dist/build.json).
  const { build } = JSON.parse(await readFile(new URL("../../extension/dist/build.json", import.meta.url), "utf8")) as { build: string };
  await panel.evaluate(async ({ context, build }) => {
    const port = chrome.runtime.connect({ name: "sidepanel" });
    const events: any[] = [];
    window.fixtureNotes = { port, events };
    port.onMessage.addListener((message: any) => {
      if (message.type === "worker.welcome") port.postMessage({ type: "panel.context", context });
      if (message.type === "worker.target") window.fixtureNotes.tab = message.target.tab;
      if (message.type === "worker.notes") {
        const { pick, ...event } = message;
        events.push({ ...event, hasImage: pick?.screenshot?.startsWith("data:image/png;base64,") === true,
          leaked: JSON.stringify(pick ?? {}).includes("321456"),
          omitted: pick?.screenshotError, redacted: pick?.element?.selector === "[redacted]" });
      }
    });
    port.postMessage({ type: "panel.hello", windowId: (await chrome.windows.getCurrent()).id, build, nonce: crypto.randomUUID() });
  }, { context, build });
  const target = () => until("the page under review", async () => await panel.evaluate(id => {
    const tab = window.fixtureNotes.tab;
    return tab?.tabId === id ? { epoch: tab.epoch, activation: tab.activation } : undefined;
  }, tabId));
  let sequence = 0;
  let session = "";
  let grant = "";
  const send = async (op: string, fields: Record<string, unknown> = {}) => {
    const requestId = `operation-${++sequence}`;
    await panel.evaluate(message => window.fixtureNotes.port.postMessage(message), {
      type: "panel.notes", session, requestId, op, grant, ...fields,
    });
    return requestId;
  };
  const result = async (requestId: string, state: string) => {
    const event = await until(`notes ${requestId} ${state}`, async () => await panel.evaluate(({ requestId, state }) =>
      window.fixtureNotes.events.find((event: any) => event.requestId === requestId && [state, "closed", "failed"].includes(event.state)), { requestId, state }), 5000);
    assert.equal(event.state, state, `notes ${requestId}: ${event.state} ${event.reason ?? ""}`);
    return event;
  };
  const start = async () => {
    const id = await send("start", { context, tabId, ...await target() });
    ({ session, grant } = await result(id, "open"));
    return id;
  };
  const arm = async (screenshot: boolean) => {
    const id = await send("arm", { screenshot });
    await result(id, "armed");
    return id;
  };
  const first = await start();
  const before = await contentState(page);
  assert.equal(before?.overlay.owned, true);
  const a = await arm(true);
  await page.evaluate(() => {
    const field = document.querySelector("#buyer");
    field.click(); // a synthetic click must not consume the arm
    field.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await page.click("h1");
  const heading = await result(a, "marked");
  assert.equal(heading.hasImage, true, heading.omitted);
  const b = await arm(false);
  await page.focus("#receipt");
  await page.keyboard.press("Enter");
  const receipt = await result(b, "marked");
  assert.equal(receipt.hasImage, false);
  assert.equal(receipt.omitted, "Screenshot not requested.");
  assert.equal((await contentState(page))?.reported, before?.reported);
  const c = await arm(true);
  await page.click("#buyer");
  const privateField = await result(c, "marked");
  assert.equal(privateField.hasImage, false);
  assert.equal(privateField.redacted, true);
  assert.deepEqual([heading.number, receipt.number, privateField.number], [1, 2, 3]);
  await page.evaluate(() => { document.querySelector("main").style.paddingTop = "72px"; });
  await page.waitForTimeout(200);
  if (shots) await page.screenshot({ path: join(shots, "synthetic-design-note-pins.png") });
  await page.evaluate(() => {
    const host = document.querySelector("mono-agent-overlay");
    if (!host || host.shadowRoot || host.textContent) throw new Error("Overlay contents visible to the page");
    document.querySelector("h1").replaceWith(document.querySelector("h1").cloneNode(true));
  });
  assert.equal((await result(first, "missing")).number, 1);
  // Test actual isolated-world editor detection (including main-world
  // EditContext), not just markup redaction in a simulated DOM.
  for (const kind of ["textbox", "editContext"]) {
    await page.evaluate(kind => {
      const field = document.createElement("div");
      field.id = "custom";
      field.textContent = "321456";
      field.setAttribute("aria-label", "321456");
      if (kind === "textbox") field.setAttribute("role", kind);
      else field.editContext = new window.EditContext();
      document.querySelector("main").append(field);
    }, kind);
    const custom = await arm(true);
    await page.click("#custom");
    const refused = await result(custom, "marked");
    assert.equal(refused.hasImage, false, kind);
    assert.equal(refused.redacted, true, kind);
    assert.equal(refused.leaked, false, kind);
    await page.evaluate(() => document.getElementById("custom").remove());
  }
  // Unlike the user driver below, this click traverses the actual relay
  // and worker. It must receive an explicit error and cannot consume a mark.
  const exclusive = await arm(true);
  const refusedInput = await agent.run(["click", "h1"]);
  assert.equal(refusedInput.ok, false);
  assert.match(refusedInput.error, /Retry after they finish/u);
  await page.keyboard.press("Escape");
  await result(exclusive, "cancelled");
  const retried = await agent.run(["click", "h1"]);
  assert.ok(retried.ok, retried.error);
  const afterAgent = await contentState(page);
  // In-flight and grace boundary checks use deterministic worker clocks.
  await page.waitForTimeout(500);
  const gestures = await page.context().newCDPSession(page);
  try {
    await gestures.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1.5 });
    await page.waitForFunction(() => window.visualViewport.scale > 1);
    const scaled = await arm(true);
    await page.click("h1");
    const zoomed = await result(scaled, "marked");
    assert.equal(zoomed.hasImage, false);
    assert.match(zoomed.omitted, /visual viewport/u);
    await gestures.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1 });
    await page.waitForFunction(() => window.visualViewport.scale === 1);
    await page.evaluate(() => { document.body.style.minHeight = "200vh"; });
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", y?: number) => gestures.send("Input.dispatchTouchEvent", {
      type, touchPoints: y === undefined ? [] : [{ x: 360, y }],
    });
    const tap = await arm(false);
    await touch("touchStart", 150);
    await touch("touchEnd");
    await result(tap, "marked");
    assert.equal((await contentState(page))?.reported, afterAgent!.reported);
    const pan = await arm(false);
    await page.mouse.wheel(0, 60);
    await until("wheel takeover while armed", async () => (await contentState(page))?.reported === afterAgent!.reported + 1);
    await page.waitForTimeout(550); // input report throttle
    await touch("touchStart", 550);
    await touch("touchMove", 400);
    await touch("touchMove", 280);
    await touch("touchEnd");
    await until("touch pan takeover while armed", async () => (await contentState(page))!.reported > afterAgent!.reported + 1);
    await page.keyboard.press("Escape");
    await result(pan, "cancelled");
    await page.evaluate(() => { document.body.style.minHeight = ""; window.scrollTo(0, 0); });
  } finally { await gestures.detach(); }
  const afterScrolling = await contentState(page);
  await page.focus("#buyer");
  const keyboard = await arm(false);
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Escape");
  await result(keyboard, "cancelled");
  assert.equal((await contentState(page))?.reported, afterScrolling!.reported + 1);
  await result(await send("validate"), "validated");
  const address = page.url();
  for (const op of ["pushState", "replaceState", "back", "forward"]) {
    const id = op === "pushState" ? first : await start();
    await arm(true);
    await page.evaluate(op => {
      if (op === "back" || op === "forward") window.history[op]();
      else window.history[op]({ step: op }, "", window.location.href);
    }, op);
    await result(id, "closed");
    assert.equal(page.url(), address);
    await result(await send("validate"), "failed");
    // Chrome can also emit tabs.onUpdated for an unchanged URL. Wait for a
    // fresh, coalesced worker target rather than using the previous row.
    await panel.evaluate(context => {
      window.fixtureNotes.tab = undefined;
      window.fixtureNotes.port.postMessage({ type: "panel.context", context });
    }, context);
    await target();
  }
  const last = await start();
  const original = await arm(false);
  await page.click("#receipt");
  await result(original, "marked");
  await arm(true);
  await panel.bringToFront();
  await result(last, "paused");
  await page.evaluate(() => {
    const original = document.querySelector("#receipt");
    original.replaceWith(original.cloneNode(true));
  });
  await page.bringToFront();
  await result(await send("validate"), "failed");
  const resumed = await result(await send("resume", { context, retained: [1], ...await target() }), "open");
  await result(await send("validate"), "failed"); // no renewed authority for an old grant
  assert.equal((await result(last, "missing")).number, 1);
  grant = resumed.grant;
  await result(await send("validate"), "validated");
  await arm(true);
  await page.goto(`${address}?step=next`);
  await result(last, "closed");
  await page.goBack();
  assert.equal(page.url(), address);
  await result(await send("validate"), "failed");
  await panel.evaluate(context => {
    window.fixtureNotes.tab = undefined;
    window.fixtureNotes.port.postMessage({ type: "panel.context", context });
  }, context);
  await start();
  await arm(true);
  await panel.evaluate(() => window.fixtureNotes.port.disconnect());
  await page.waitForTimeout(200);
  await page.click("#receipt");
  await page.waitForURL("**/receipt?*");
  await page.goBack();
  assert.equal(page.url(), address);
}

/** Click a button inside the closed overlay: find the overlay's hit box with elementFromPoint, then click at a fixed offset from its edge. */
async function clickOverlay(page: Page, where: "pill" | "banner", fromRight: number): Promise<void> {
  const box = await page.evaluate(([area]) => {
    const host = document.querySelector("mono-agent-overlay");
    if (host === null) return null;
    const ys = area === "pill"
      ? Array.from({ length: 60 }, (_, index) => window.innerHeight - 4 - index)
      : Array.from({ length: 120 }, (_, index) => 4 + index);
    const centerX = window.innerWidth / 2;
    const hitYs = ys.filter((y) => document.elementFromPoint(centerX, y) === host);
    if (hitYs.length === 0) return null;
    const y = (Math.min(...hitYs) + Math.max(...hitYs)) / 2;
    const xs = Array.from({ length: Math.floor(window.innerWidth / 2) }, (_, index) => index * 2).filter((x) => document.elementFromPoint(x, y) === host);
    return { y, right: Math.max(...xs) };
  }, [where] as const);
  if (box === null) throw new Error(`No overlay ${where} on ${page.url()}`);
  await page.mouse.click(box.right - fromRight, box.y);
}

/** Files in a zip (central directory walk), inflating the entries asked for. */
function unzip(zip: Buffer, wanted: readonly string[]): { names: string[]; files: Record<string, Buffer> } {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = zip.readUInt16LE(end + 10);
  let offset = zip.readUInt32LE(end + 16);
  const names: string[] = [];
  const files: Record<string, Buffer> = {};
  for (let index = 0; index < count; index += 1) {
    const method = zip.readUInt16LE(offset + 10);
    const size = zip.readUInt32LE(offset + 20);
    const nameLength = zip.readUInt16LE(offset + 28);
    const extra = zip.readUInt16LE(offset + 30);
    const comment = zip.readUInt16LE(offset + 32);
    const local = zip.readUInt32LE(offset + 42);
    const name = zip.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    names.push(name);
    if (wanted.includes(name)) {
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const body = zip.subarray(start, start + size);
      files[name] = method === 8 ? inflateRawSync(body) : body;
    }
    offset += 46 + nameLength + extra + comment;
  }
  return { names, files };
}

export interface ChromeExtensionResult {
  readonly extensionId: string;
  readonly driver: string;
  readonly group: { readonly title: string; readonly color: string; readonly urls: readonly string[] };
  readonly agentTitle: string;
  readonly popup: { readonly origin: string; readonly grouped: boolean };
  readonly overlayWhileAgentDrives: { readonly driver: string | null; readonly cursor: boolean; readonly shownInPage: readonly string[] };
  readonly takeover: { readonly relayDriver: string; readonly agentPaused: boolean; readonly handedBack: boolean; readonly agentResumed: boolean };
  readonly handoff: readonly string[];
  readonly sharedTab: { readonly origin: string; readonly listedAfterOwn: boolean; readonly activeStayed: boolean };
  /** The console's group view: hosts only, exact-tab focus, a no-store JPEG of one tab, nothing across conversations. */
  readonly consoleView: { readonly hostsOnly: boolean; readonly focusedAgentTab: boolean; readonly screenshot: boolean; readonly crossThreadRefused: boolean };
  readonly reattach: { readonly detached: number; readonly commandAfter: boolean; readonly attachedAgain: boolean };
  readonly pick: { readonly attachments: readonly string[]; readonly pageClickSuppressed: boolean; readonly toggleAttachments: number };
  /** Share this tab from the side panel, before any agent used the conversation; discovery, explicit selection; Stop sharing. */
  readonly share: {
    readonly offered: string; readonly groupTitle: string; readonly origin: string; readonly sameWindow: boolean;
    readonly relay: { readonly tabCount: number; readonly sharedTabCount: number; readonly agentConnected: boolean };
    readonly composerDetail: string;
    readonly beforeFirstBrowse: { readonly shared: boolean; readonly active: boolean };
    readonly agent: { readonly ownTabFirst: boolean; readonly sharedListed: boolean; readonly selectedTitle: string; readonly selectedNowOwn: boolean };
    readonly otherConversation: { readonly row: string; readonly action: string | null; readonly groupKept: boolean };
    readonly restricted: { readonly row: string; readonly action: string | null };
    readonly stopped: { readonly ungrouped: boolean; readonly agentTabKept: boolean; readonly sharedTabCount: number };
  };
  /** A pick rich enough for a layout bug, redacted, in the panel's conversation. */
  readonly richPick: {
    readonly flags: readonly string[]; readonly source: string; readonly undeclared: boolean; readonly styles: boolean;
    readonly parentChain: boolean; readonly leaked: readonly string[]; readonly redacted: boolean; readonly attachments: number; readonly status: readonly string[];
  };
  /** The panel's pick feedback: in its own bar, never over the framed console. */
  readonly pickStatus: {
    readonly shown: readonly string[]; readonly inBar: boolean; readonly coversConsole: boolean; readonly clearedWithinMs: number;
    readonly error: { readonly kind: string; readonly inBar: boolean; readonly coversConsole: boolean; readonly stayed: boolean; readonly clearedByPick: boolean };
  };
  readonly download: { readonly available: boolean; readonly zipId: string; readonly files: readonly string[] };
  readonly connectChrome: {
    readonly local: boolean; readonly folderShown: boolean; readonly state: string; readonly summary: boolean;
    readonly test: readonly string[]; readonly tabsUnchanged: boolean; readonly debuggerUnchanged: boolean; readonly remoteHidesFolder: boolean;
  };
  readonly disconnect: { readonly agentError: boolean; readonly mint: string; readonly reconnected: boolean };
  readonly archived: { readonly color: string; readonly tabsKept: boolean };
  readonly readyFallback: boolean;
}

export const checkChromeExtension: BrowserCommand<[]> = async (context) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  const { chromium } = await import("playwright");
  const { startWebServer } = await import(/* @vite-ignore */ new URL("../../dist/server.js", import.meta.url).href);
  const { prepareWebStatePaths } = await import(/* @vite-ignore */ new URL("../../dist/state-paths.js", import.meta.url).href);
  const extensionDir = fileURLToPath(new URL("../../extension/dist/", import.meta.url));
  const manifest = JSON.parse(await readFile(join(extensionDir, "manifest.json"), "utf8")) as { key: string; version: string };
  assert.equal(chromeExtensionIdFromManifestKey(manifest.key), ID, "the built manifest key yields the pinned id");
  const cache = new URL("../node_modules/.cache/", import.meta.url);
  await mkdir(cache, { recursive: true });
  const root = await mkdtemp(fileURLToPath(new URL("chrome-extension-", cache)));
  const shots = process.env.VITE_CHROME_EXTENSION_SHOTS;
  const composerShots = process.env.VITE_CHROME_COMPOSER_SHOTS;
  if (composerShots) await mkdir(composerShots, { recursive: true });
  const composerShot = async (page: Page, name: string) => {
    if (composerShots) await page.screenshot({ path: join(composerShots, `${name}.png`), animations: "disabled" });
  };
  // Exercise the same composer in the built web console and extension frame.
  const inspectComposer = async (page: Page, view: Page | FrameLocator, name: string) => {
    const input = view.getByRole("combobox", { name: "Message" });
    const remove = view.getByRole("button", { name: "Use Browser — turn off Chrome for new messages" });
    const tools = view.getByRole("button", { name: "Add files and tools" });
    const toggle = view.getByRole("menuitemcheckbox", { name: "Use Chrome", exact: true });
    await remove.click();
    await remove.waitFor({ state: "hidden" });
    const width = (await input.boundingBox())!.width;
    await composerShot(page, `${name}-idle`);
    // This menu session sees a disconnected relay; the reopen below uses the real one.
    await withDisconnectedStatus(page, view, async (reads) => {
      await tools.click();
      await view.getByText("Chrome disconnected", { exact: true }).waitFor();
      assert.ok(reads() >= 1, "the menu read status in the disconnected interval");
      assert.equal(await toggle.getAttribute("aria-disabled"), "true");
      assert.equal(await toggle.getAttribute("aria-checked"), "false");
      await composerShot(page, `${name}-unavailable`);
      await view.getByRole("menuitem", { name: "Browser options" }).click();
      const settings = view.getByRole("menuitem", { name: "Chrome settings" });
      await until("the expanded menu to fit above the toolbar", async () => {
        const item = await settings.boundingBox();
        const trigger = await tools.boundingBox();
        return !!item && !!trigger && item.y + item.height <= trigger.y;
      });
      await composerShot(page, `${name}-expanded`);
      await page.keyboard.press("Escape");
      await toggle.waitFor({ state: "hidden" });
    });
    await tools.click();
    await toggle.click();
    await remove.waitFor();
    assert.equal((await input.boundingBox())!.width, width);
    await tools.click();
    const chooser = page.waitForEvent("filechooser");
    await view.getByRole("menuitem", { name: "Upload files" }).click();
    await (await chooser).setFiles({ name: "order.txt", mimeType: "text/plain", buffer: Buffer.from("Example order") });
    const file = view.locator('.composer-attachments .attachment-chip[aria-label="document attachment"]');
    await file.waitFor();
    // Base UI keeps a closed menu laid out until an animation frame confirms
    // it has no exit animation. Measure the settled composer: while a
    // background frame renders nothing, the closing menu otherwise keeps its
    // pre-resize position and extends the document's scroll height.
    await view.locator(".attachment-menu").waitFor({ state: "detached" });
    const chip = (await remove.boundingBox())!;
    assert.ok(chip.y + chip.height <= (await file.boundingBox())!.y);
    assert.equal((await input.boundingBox())!.width, width);
    assert.equal(await remove.innerText(), "Use Browser");
    await composerShot(page, `${name}-active-file`);
    if (name === "panel-320") {
      await page.setViewportSize({ width: 320, height: 540 });
      await checkPanelSend(page, "short-dark-320-active-file");
      await composerShot(page, "panel-320-short-active-file");
      await page.setViewportSize({ width: 320, height: 720 });
      await checkPanelSend(page, "restored-dark-320-active-file");
      await composerShot(page, "panel-320-restored-active-file");
    }
    await file.getByRole("button", { name: "Remove file" }).click();
    await file.waitFor({ state: "hidden" });
  };
  if (shots) await mkdir(shots, { recursive: true });
  const shot = async (page: Page, name: string): Promise<void> => {
    if (shots) await page.screenshot({ path: join(shots, name), animations: "disabled" });
  };
  /** What the tab shows in Chrome's window, captured by the extension itself (overlay included). */
  let capture = async (_name: string): Promise<void> => undefined;

  const held: ReadableStreamDefaultController<Uint8Array>[] = [];
  const instance = crypto.randomUUID();
  const dispatches: { browserIntent: object; metadata: { web: { userMessageId: string } } }[] = [];
  const fetchImpl = async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.pathname === "/v1/info") return Response.json({ schema: 1, label: "Example Agent", model: "fixture/olive", pid: process.pid, startedAt: agentRecord.source.startedAt,
      capabilities: { browserReadiness: { version: 1, instance, sourceId: "example" }, browserIntent: { version: 1, instance, sourceId: "example" }, attachments: true } });
    if (url.pathname === "/v1/browser/check") return Response.json({ version: 1,
      process: { pid: process.pid, startedAt: agentRecord.source.startedAt }, cli: { state: "compatible", version: "0.33.1" },
      policy: { browser: true, commands: true, status: true, handoff: true },
      sandbox: { state: "off", sharedLoopback: true, isolatedNetwork: true } });
    if (url.pathname === "/v1/browser/turns") {
      dispatches.push(JSON.parse(String(init?.body)) as typeof dispatches[number]);
      return new Response(new ReadableStream<Uint8Array>({ start(controller) { held.push(controller); } }), { headers: { "content-type": "application/x-ndjson" } });
    }
    return new Response(null, { status: 404 });
  };
  const agentRecord = {
    baseUrl: "http://127.0.0.1:44012",
    source: { schema: "agent-runtime.trace-source.v1", sourceId: "example", label: "Example Agent",
      artifactDir: join(root, "example"), pid: process.pid, status: "running", health: "running",
      startedAt: "2030-01-02T12:00:00.000Z", updatedAt: "2030-01-02T12:00:00.000Z", warnings: [] },
  };
  const site = fixtureSite();
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  const siteUrl = `http://127.0.0.1:${String((site.address() as { port: number }).port)}`;
  const port = await freePort();
  const server: { port: number; stateDir: string; stop(): Promise<void> } = await startWebServer({
    port, host: "127.0.0.1", name: "Example Console", stateDir: join(root, "state"), voice: false, env: {},
    staticDir: fileURLToPath(new URL("../dist/", import.meta.url)), discoveryIntervalMs: 0, purgeIntervalMs: 0,
    discoverImpl: async () => [agentRecord], fetchImpl,
  });
  const base = `http://127.0.0.1:${String(port)}`;
  const browser: BrowserContext = await chromium.launchPersistentContext(join(root, "profile"), {
    // No viewport emulation: pages get the real window's size, which is what the extension's captures show.
    channel: "chromium", headless: true, viewport: null, colorScheme: "light", reducedMotion: "reduce",
    // A Chromium build other than the one this Playwright pins (CHROME_EXTENSION_E2E_CHROMIUM), when only that one is installed.
    ...(process.env.CHROME_EXTENSION_E2E_CHROMIUM === undefined ? {} : { executablePath: process.env.CHROME_EXTENSION_E2E_CHROMIUM }),
    args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`, "--window-size=1280,900", "--force-device-scale-factor=1"],
  });
  const plain = await chromium.launch();
  let driver: AgentDriver | undefined;
  try {
    const worker: Worker = browser.serviceWorkers().find((item) => item.url().startsWith(`chrome-extension://${ID}/`))
      ?? await browser.waitForEvent("serviceworker", { predicate: (item) => item.url().startsWith(`chrome-extension://${ID}/`) });
    capture = async (name: string) => {
      if (!shots) return;
      await new Promise((resolve) => setTimeout(resolve, 250));
      const dataUrl = await worker.evaluate(async () => await chrome.tabs.captureVisibleTab(undefined, { format: "png" })) as string;
      await writeFile(join(shots, name), Buffer.from(dataUrl.replace(/^data:image\/png;base64,/u, ""), "base64"));
    };
    const status = async () => await (await fetch(`${base}/api/v1/browser/status`)).json() as {
      connected: boolean; groups: Array<{ threadId: string; driver: string }>;
    };
    // Options page equivalent: point the extension at this console.
    await worker.evaluate(async (url: string) => { await chrome.storage.local.set({ consoleUrl: url }); }, base);
    await until("the extension to connect", async () => (await status()).connected);
    const snapshot = async () => await worker.evaluate(() => (globalThis as unknown as { monoAgentHost: { snapshot(): unknown } }).monoAgentHost.snapshot()) as {
      sessions: Array<{ thread: string; groupId: number | null; color: string | null; title: string }>;
      tabs: Array<{ tabId: number; thread: string; origin: string; attached: boolean; targetId: string | null }>;
    };
    const overlayFor = async (tabId: number) => await worker.evaluate((id) => (globalThis as unknown as { monoAgentHost: { overlayFor(id: number): unknown } }).monoAgentHost.overlayFor(id), tabId) as {
      driver: string | null; cursor: unknown; handoff: unknown;
    };

    const paths = await prepareWebStatePaths({ stateDir: server.stateDir });
    const ingress = JSON.parse(await readFile(paths.notificationIngress, "utf8")) as { url: string; token: string };
    const liveTurn = async (text: string) => {
      const created = await fetch(`${base}/api/v1/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceId: "example" }) });
      const threadId = ((await created.json()) as { thread: { id: string } }).thread.id;
      return await liveTurnIn(threadId, text);
    };
    const liveTurnIn = async (threadId: string, text: string, fromComposer?: () => Promise<string>) => {
      const before = held.length;
      const submit = async () => {
        const submitted = await fetch(`${base}/api/v1/threads/${threadId}/composer-submissions`, {
          method: "POST", headers: { "content-type": "application/json", origin: base, "X-Mono-Browser-Instance": instance },
          body: JSON.stringify({ browserMode: "shared", submissionId: crypto.randomUUID(), text }),
        });
        assert.equal(submitted.status, 202);
        return ((await submitted.json()) as { turn: { id: string } }).turn.id;
      };
      const turnId = await (fromComposer ?? submit)();
      await until("the turn to reach the agent", async () => held.length > before);
      const stream = held[before]!;
      const { browserIntent, metadata } = dispatches[before]!;
      const owner = async (action: { phase: "claim" | "bind" } | { client: "commands" | "tool" }) => {
        const route = "phase" in action ? "admission" : "turns";
        const response = await fetch(new URL(`/internal/v2/browser/${route}`, ingress.url), {
          method: "POST", headers: { authorization: `Bearer ${ingress.token}`, "content-type": "application/json" },
          body: JSON.stringify({ ...browserIntent, threadId, turnId, userMessageId: metadata.web.userMessageId, ...action }),
        });
        assert.equal(response.status, 200);
        return await response.json() as { status: string; endpoint?: string; capability?: string };
      };
      await owner({ phase: "claim" });
      const minted = await owner({ client: "commands" });
      await owner({ client: "tool" });
      await owner({ phase: "bind" });
      return {
        threadId, minted,
        finish: () => {
          stream.enqueue(new TextEncoder().encode(`${JSON.stringify({ kind: "finish", finalText: "Done" })}\n`));
          stream.close();
        },
      };
    };

    // 1. An agent opens a tab: it lands in the conversation's own group.
    const turn = await liveTurn("Compare two example checkout pages");
    assert.equal(turn.minted.status, "connected");
    // VITE_CHROME_EXTENSION_DRIVER=cdp-script forces the scripted client (to check the fallback itself).
    const binary = process.env.VITE_CHROME_EXTENSION_DRIVER === "cdp-script" ? undefined : findAgentBrowser();
    driver = binary === undefined ? await cdpScriptDriver(turn.minted.endpoint!) : await agentBrowserDriver(binary, root, turn.minted.endpoint!, "ext-e2e");
    const agent = driver;
    const opened = await agent.run(["open", `${siteUrl}/checkout`]);
    assert.ok(opened.ok, `agent open: ${opened.error}`);
    const groups = await worker.evaluate(async () => Promise.all((await chrome.tabGroups.query({})).map(async (group: ChromeGroup) => ({
      title: group.title ?? "", color: group.color, urls: (await chrome.tabs.query({ groupId: group.id })).map((tab: ChromeTab) => tab.url ?? ""),
    })))) as Array<{ title: string; color: string; urls: string[] }>;
    assert.equal(groups.length, 1, JSON.stringify(groups));
    const group = groups[0]!;
    const agentTab = (await snapshot()).tabs.find((tab) => tab.thread === turn.threadId)!;
    const checkout = await until("the agent's tab as a page", async () => browser.pages().find((page) => page.url().startsWith(`${siteUrl}/checkout`)));

    // 2. Agent input shows the overlay: frame, cursor, pill.
    assert.ok((await agent.run(["fill", "#name", "Morgan"])).ok);
    assert.ok((await agent.run(["click", "#go"])).ok);
    const agentTitle = String(((await agent.run(["title"])).data as { title?: string } | null)?.title);
    const overlay = await overlayFor(agentTab.tabId);
    const inPage = await contentState(checkout);
    await capture("synthetic-page-agent-driving.png");

    // A link the agent's page opens in a new tab joins the group as the agent's.
    assert.ok((await agent.run(["click", "#help"])).ok);
    const popup = await until("the popup in the group", async () => (await snapshot()).tabs.find((tab) => tab.thread === turn.threadId && tab.tabId !== agentTab.tabId));
    const popupGrouped = await worker.evaluate(async (tabId: number) => (await chrome.tabs.get(tabId)).groupId !== -1, popup.tabId) as boolean;
    await worker.evaluate(async (tabId: number) => { await chrome.tabs.remove(tabId); }, popup.tabId);
    await until("the popup to close", async () => !(await snapshot()).tabs.some((tab) => tab.tabId === popup.tabId));
    await checkout.bringToFront();

    // 3. D4: the user's own input pauses the agent; Hand back resumes it.
    // A person's click, a moment after the agent's last one.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await checkout.mouse.click(40, 600);
    const currentDriver = async () => (await status()).groups.find((item) => item.threadId === turn.threadId)?.driver;
    const relayDriver = await until("the relay to see the user driving", async () => await currentDriver() === "user" ? "user" : undefined);
    // A repeat click sets the same title, so count actual deliveries in the fixture.
    const saves = async () => Number(await checkout.locator("#go").getAttribute("data-clicks", { timeout: 5_000 }));
    assert.equal(await saves(), 1, "initial agent click reached the page once");
    const paused = await agent.run(["click", "#go"]);
    assert.equal(await saves(), 1, "no click reached the page during take-over");
    // The extension can refuse the selector's page script before the CLI
    // reaches Input (where the relay would refuse it). Neither a generic
    // locator failure nor a timeout counts as a take-over refusal.
    const pauseReason = paused.error.includes("The user is interacting with this tab. Retry after they finish.") ? "extension"
      : paused.error.includes("The user is driving this tab in shared Chrome") ? "relay" : "unrecognized";
    const agentPaused = paused.ok === false && pauseReason !== "unrecognized";
    assert.ok(agentPaused, `take-over click: driver=${agent.kind}, failed=${paused.ok === false}, refusal=${pauseReason}`);
    await capture("synthetic-page-user-driving.png");
    assert.equal(await currentDriver(), "user", "take-over still active before Hand back");
    await clickOverlay(checkout, "pill", 8 + 48);
    const handedBack = await until("the hand-back", async () => {
      const current = await currentDriver();
      return current === "idle" || current === "agent";
    });
    const resumed = await agent.run(["click", "#go"]);
    assert.equal(await saves(), 2, "the agent click after Hand back reached the page once");

    // 4. D5: BrowserHandoff waits for Done or Cancel in the page banner.
    const handoff = async (button: "done" | "cancel"): Promise<string> => {
      const answer = fetch(new URL("/internal/v1/browser/handoff", ingress.url), {
        method: "POST", headers: { authorization: `Bearer ${turn.minted.capability!}`, "content-type": "application/json" },
        body: JSON.stringify({ reason: "Sign in to the example shop with the test account, then press Done." }),
      }).then(async (response) => ((await response.json()) as { outcome: string }).outcome);
      await until("the banner", async () => (await overlayFor(agentTab.tabId)).handoff !== null);
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (button === "done") await capture("synthetic-page-needs-you.png");
      await clickOverlay(checkout, "banner", button === "done" ? 2 + 14 + 96 + 12 + 48 : 2 + 14 + 48);
      return await answer;
    };
    const handoffOutcomes = [await handoff("done"), await handoff("cancel")];

    // 5. R6: a tab the user adds to the group is shared, listed after the agent's own, never made active.
    const userPage = await browser.newPage();
    await userPage.goto(`${siteUrl}/shared`);
    // People drag a tab into a group seconds after opening it, not within the popup window.
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    await worker.evaluate(async ({ url, title }) => {
      const [tab] = await chrome.tabs.query({ url });
      const [target] = await chrome.tabGroups.query({ title });
      await chrome.tabs.group({ groupId: target!.id, tabIds: [tab!.id!] });
    }, { url: `${siteUrl}/shared`, title: group.title });
    // Registered, then announced to the relay (its target id resolved): only then can a listing include it.
    await until("the shared tab in the registry", async () => (await snapshot()).tabs.some((tab) => tab.thread === turn.threadId && tab.origin === "user" && tab.targetId !== null))
      .catch(async (error: unknown) => {
        const groups = await worker.evaluate(async () => JSON.stringify(await Promise.all((await chrome.tabs.query({})).map((tab: { id: number; groupId: number; url: string }) => ({ id: tab.id, groupId: tab.groupId, url: tab.url })))));
        throw new Error(`${String(error)} ${JSON.stringify(await snapshot())} ${groups}`);
      });
    const listed = ((await agent.run(["tabs"])).data as { tabs?: Array<{ url: string }> } | null)?.tabs ?? [];
    const activeUrl = String(((await agent.run(["url"])).data as { url?: string } | null)?.url);
    const sharedOrigin = (await snapshot()).tabs.find((tab) => tab.thread === turn.threadId && tab.origin === "user")?.origin ?? "missing";

    // 5b. The console's own view of the group: exact-tab focus and an on-demand live view, through the real extension.
    const consoleView = async (path: string, body: unknown) => await fetch(`${base}/api/v1/browser/threads/${turn.threadId}${path}`, {
      method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify(body),
    });
    const sharedTab = (await snapshot()).tabs.find((tab) => tab.thread === turn.threadId && tab.origin === "user")!;
    const detailBody = await (await consoleView("", {})).json() as { tabs: Array<{ targetId: string; host: string; origin: string }> };
    const focused = await (await consoleView("/focus", { targetId: agentTab.targetId! })).json() as { active: boolean; windowFocused: boolean };
    const agentActive = await worker.evaluate(async (tabId: number) => (await chrome.tabs.get(tabId)).active, agentTab.tabId) as boolean;
    const shotResponse = await consoleView("/screenshot", { targetId: agentTab.targetId! });
    const shotBytes = new Uint8Array(await shotResponse.arrayBuffer());
    const otherThread = await fetch(`${base}/api/v1/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceId: "example" }) });
    const otherId = ((await otherThread.json()) as { thread: { id: string } }).thread.id;
    const crossThread = await fetch(`${base}/api/v1/browser/threads/${otherId}/focus`, {
      method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ targetId: agentTab.targetId! }),
    });
    // Leave the conversation list as the later steps expect it.
    await fetch(`${base}/api/v1/threads/${otherId}`, { method: "PATCH", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ archived: true }) });
    await fetch(`${base}/api/v1/threads/${otherId}`, { method: "DELETE", headers: { origin: base } });
    const consoleViewResult = {
      hostsOnly: detailBody.tabs.every((tab) => !tab.host.includes("/")) && detailBody.tabs.some((tab) => tab.targetId === sharedTab.targetId && tab.origin === "user"),
      focusedAgentTab: focused.active && agentActive,
      screenshot: shotResponse.status === 200 && shotResponse.headers.get("cache-control") === "no-store" && shotBytes[0] === 0xff && shotBytes[1] === 0xd8,
      crossThreadRefused: crossThread.status === 409 || crossThread.status === 404,
    };

    // 6. R2/D8: a detached debugger comes back on the next command.
    const detached = await worker.evaluate(() => (globalThis as unknown as { monoAgentHost: { detachIdleTabs(): Promise<number> } }).monoAgentHost.detachIdleTabs());
    const afterDetach = await agent.run(["title"]);
    const attachedAgain = (await snapshot()).tabs.find((tab) => tab.tabId === agentTab.tabId)?.attached === true;

    // 7. D6: Alt/Option-click in the page reaches the side panel's console as two attachments.
    // Seed both conversations before the panel bootstraps. The navigation in
    // 7b should not depend on a background iframe receiving a live rename.
    const shareCreated = await fetch(`${base}/api/v1/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceId: "example" }) });
    assert.equal(shareCreated.status, 201);
    const shareThreadId = ((await shareCreated.json()) as { thread: { id: string } }).thread.id;
    const renamed = await fetch(`${base}/api/v1/threads/${shareThreadId}`, {
      method: "PATCH", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ title: "Fix the example checkout layout" }),
    });
    assert.equal(renamed.status, 200, await renamed.clone().text());
    const pickThread = await fetch(`${base}/api/v1/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceId: "example" }) });
    assert.equal(pickThread.status, 201);
    const panel = await browser.newPage();
    await panel.setViewportSize({ width: 400, height: 800 });
    panel.setDefaultTimeout(15_000);
    const frame = panel.frameLocator("#console");
    const firstInput = frame.getByRole("combobox", { name: "Message" });
    const useChrome = frame.getByRole("button", { name: "Use Browser — turn off Chrome for new messages", exact: true });
    await withPendingPanelStatus(panel, base, `chrome-extension://${ID}/sidepanel.html`, async () => {
      await firstInput.fill("Review the order");
      assert.equal(await frame.getByRole("button", { name: "Send message" }).isDisabled(), true);
      assert.equal(await useChrome.count(), 0);
      await panel.setViewportSize({ width: 320, height: 720 });
      await frame.getByRole("button", { name: "Continue without Chrome" }).waitFor();
      await composerShot(panel, "panel-320-pending");
      await panel.setViewportSize({ width: 400, height: 800 });
    });
    await useChrome.waitFor();
    assert.equal(await firstInput.inputValue(), "Review the order");
    await firstInput.fill("");
    await useChrome.click();
    await useChrome.waitFor({ state: "hidden" });
    await composerShot(panel, "panel-off-400");
    // Record every pick status the panel shows: where it sits, whether anything covers the console, how long it stays.
    const watchStatus = (): void => {
      type Entry = { text: string; kind: string; inBar: boolean; coversConsole: boolean; shownAt: number; hiddenAt?: number };
      const log: Entry[] = [];
      (window as unknown as { pickStatusLog: Entry[] }).pickStatusLog = log;
      const status = document.querySelector("#status");
      const consoleFrame = document.querySelector("#console");
      const covers = (): boolean => {
        const box = consoleFrame.getBoundingClientRect();
        // The composer's Send button sits at the frame's bottom right; probe there, the centre and every corner.
        const points = [[box.right - 24, box.bottom - 24], [box.left + 24, box.bottom - 24], [box.left + box.width / 2, box.top + box.height / 2], [box.left + 24, box.top + 24], [box.right - 24, box.top + 24]];
        const own = status.getBoundingClientRect();
        const overlaps = own.width > 0 && own.bottom > box.top && own.top < box.bottom && own.right > box.left && own.left < box.right;
        return overlaps || points.some(([x, y]) => document.elementFromPoint(x, y) !== consoleFrame);
      };
      // Every status write replaces the text node, so each one is a childList record.
      new MutationObserver((records: readonly { readonly type: string }[]) => {
        const last = log.at(-1);
        if (!status.hidden && status.textContent !== "" && records.some((record) => record.type === "childList")) {
          if (last !== undefined && last.hiddenAt === undefined) last.hiddenAt = performance.now();
          log.push({ text: status.textContent ?? "", kind: status.dataset.kind ?? "", inBar: status.closest("header.bar") !== null, coversConsole: covers(), shownAt: performance.now() });
        } else if (status.hidden && last !== undefined && last.hiddenAt === undefined) last.hiddenAt = performance.now();
      }).observe(status, { attributes: true, childList: true, characterData: true, subtree: true });
    };
    await panel.evaluate(watchStatus);
    type StatusEntry = { text: string; kind: string; inBar: boolean; coversConsole: boolean; shownAt: number; hiddenAt?: number };
    const statusLog = async (): Promise<StatusEntry[]> => await panel.evaluate(() => (window as unknown as { pickStatusLog: StatusEntry[] }).pickStatusLog);
    await checkout.bringToFront();
    await checkout.click("#note", { modifiers: ["Alt"] });
    const chips = frame.locator(".composer-attachments .attachment-chip");
    await frame.locator('.composer-attachments .attachment-chip[aria-label="image attachment"]').waitFor();
    await frame.locator('.composer-attachments .attachment-chip[aria-label="document attachment"]').waitFor();
    const attachments = await chips.locator(".attachment-name").allInnerTexts();
    // The confirmation is visible now; keep a picture of it (best effort: the panel is a background tab here).
    if (shots) await panel.screenshot({ path: join(shots, "synthetic-sidepanel-pick-status-400x800.png"), animations: "disabled", timeout: 5_000 }).catch(() => undefined);
    const pageClickSuppressed = await checkout.evaluate(() => document.querySelector("#note").dataset.clicks === undefined);
    // The panel's Pick button arms one plain click.
    await panel.bringToFront();
    await panel.getByRole("button", { name: "Pick element" }).click();
    await until("the pick toggle", async () => await panel.getByRole("button", { name: "Pick element" }).getAttribute("aria-pressed") === "true");
    await checkout.bringToFront();
    await checkout.click("h1");
    // The note, then its screenshot: wait for both.
    await until("the toggled pick", async () => await chips.count() >= 4, 15_000).catch(() => undefined);
    const toggleAttachments = await chips.count();
    await frame.getByRole("combobox", { name: "Message" }).fill("The note button overlaps the footer on narrow screens.");
    await panel.bringToFront();
    const picksShown = await until("both pick confirmations to clear", async () => {
      // "Adding…" (pending) precedes each confirmation; the confirmations are what the user is told.
      const log = (await statusLog()).filter((entry) => entry.kind === "done");
      return log.length >= 2 && log.every((entry) => entry.hiddenAt !== undefined) ? log : undefined;
    }, 10_000);
    await shot(panel, "synthetic-sidepanel-pick-chips-400x800.png");
    // A pick that lost its screenshot: the error stays in the bar (not over the console) until the next Pick.
    const errorFrom = (await statusLog()).length;
    await worker.evaluate(() => (globalThis as unknown as { monoAgentHost: { broadcastPanels(message: unknown): void } }).monoAgentHost
      .broadcastPanels({ type: "worker.pick-failed", message: "The element was picked without a screenshot: Error: example capture failure" }));
    const panelStatus = panel.locator("header.bar #status");
    await panelStatus.waitFor();
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    const errorStayed = await panelStatus.isVisible();
    await shot(panel, "synthetic-sidepanel-pick-error-400x800.png");
    const errorEntry = (await statusLog())[errorFrom];
    await panel.getByRole("button", { name: "Pick element" }).click();
    const clearedByPick = await until("the Pick toggle to clear the error", async () => await panelStatus.isHidden());
    await panel.getByRole("button", { name: "Pick element" }).click();
    await until("the pick toggle off", async () => await panel.getByRole("button", { name: "Pick element" }).getAttribute("aria-pressed") === "false");
    const pickStatus: ChromeExtensionResult["pickStatus"] = {
      shown: picksShown.map((entry) => entry.text),
      inBar: picksShown.every((entry) => entry.inBar),
      coversConsole: picksShown.some((entry) => entry.coversConsole),
      clearedWithinMs: Math.max(...picksShown.map((entry) => entry.hiddenAt! - entry.shownAt)) <= 2_500 ? 2_500 : -1,
      error: { kind: errorEntry?.kind ?? "missing", inBar: errorEntry?.inBar === true, coversConsole: errorEntry?.coversConsole !== false, stayed: errorStayed, clearedByPick },
    };

    // 7b. Share this tab from the side panel, in a conversation no agent has used yet.
    type TabInfo = { id: number; windowId: number; groupId: number; active: boolean; url: string };
    const findTab = async (prefix: string): Promise<TabInfo | null> => await worker.evaluate(async (start: string) => {
      const tab = (await chrome.tabs.query({})).find((item: { url?: string }) => (item.url ?? "").startsWith(start));
      return tab === undefined ? null : { id: tab.id, windowId: tab.windowId, groupId: tab.groupId, active: tab.active, url: tab.url };
    }, prefix) as TabInfo | null;
    const activate = async (tabId: number): Promise<void> => { await worker.evaluate(async (id: number) => { await chrome.tabs.update(id, { active: true }); }, tabId); };
    const relayGroup = async (threadId: string) => (await (await fetch(`${base}/api/v1/browser/status`)).json() as {
      groups: Array<{ threadId: string; tabCount: number; sharedTabCount: number; agentConnected: boolean }>;
    }).groups.find((item) => item.threadId === threadId);
    // Finish switching conversations while the panel is still in front.
    await panel.setViewportSize({ width: 360, height: 800 });
    await frame.getByRole("button", { name: "Back to dashboard" }).click();
    await frame.getByRole("button", { name: "Open Fix the example checkout layout" }).click();
    await frame.getByRole("combobox", { name: "Message" }).waitFor();
    const layoutPage = await browser.newPage();
    await layoutPage.goto(`${siteUrl}/layout`);
    const panelTab = (await findTab(`chrome-extension://${ID}/sidepanel.html`))!;
    let layoutTab = (await findTab(`${siteUrl}/layout`))!;
    // The panel page stands in for Chrome's side panel of the window it is in: keep the page it looks at in that window.
    if (layoutTab.windowId !== panelTab.windowId) {
      await worker.evaluate(async ({ tabId, windowId }: { tabId: number; windowId: number }) => { await chrome.tabs.move(tabId, { windowId, index: -1 }); }, { tabId: layoutTab.id, windowId: panelTab.windowId });
    }
    await activate(layoutTab.id);
    const tabAction = panel.locator("#tab-action");
    const tabText = panel.locator("#tab-text");
    const panelShot = async (name: string): Promise<void> => {
      if (shots) await panel.screenshot({ path: join(shots, name), animations: "disabled", timeout: 5_000 }).catch(() => undefined);
    };
    const offered = await until("the Share button for this tab", async () => {
      const label = await tabAction.getAttribute("aria-label");
      return await tabAction.isVisible() && label?.startsWith("Share ") === true ? `${(await tabAction.textContent()) ?? ""} | ${label}` : undefined;
    });
    await panelShot("synthetic-sidepanel-share-available-360x800.png");
    // A real click event on the button; the panel page is a background tab here, as Chrome's side panel sits beside the page.
    await tabAction.evaluate((button) => { (button as unknown as { click(): void }).click(); });
    layoutTab = await until("the tab in the conversation's group", async () => {
      const tab = await findTab(`${siteUrl}/layout`);
      return tab !== null && tab.groupId !== -1 ? tab : undefined;
    });
    const shareGroup = await worker.evaluate(async (groupId: number) => await chrome.tabGroups.get(groupId), layoutTab.groupId) as { title: string; windowId: number };
    const shareOrigin = (await snapshot()).tabs.find((tab) => tab.tabId === layoutTab.id)?.origin ?? "missing";
    const relayAfterShare = await until("the relay to count the shared tab", async () => {
      const found = await relayGroup(shareThreadId);
      return found !== undefined && found.sharedTabCount === 1 ? found : undefined;
    });
    await until("the panel to show the tab as shared", async () => await tabAction.getAttribute("data-kind") === "unshare");
    await panelShot("synthetic-sidepanel-shared-360x800.png");
    // A different conversation defaults to Chrome in the verified panel. The
    // same conversation in a normal tab defaults off, even with a shared tab.
    await useChrome.waitFor();
    await composerShot(panel, "panel-shared-360");
    const panelTools = frame.getByRole("button", { name: "Add files and tools" });
    await panel.setViewportSize({ width: 320, height: 720 });
    await panelTools.click();
    const panelChoice = frame.getByRole("menuitemcheckbox", { name: "Use Chrome" });
    assert.equal(await panelChoice.getAttribute("aria-checked"), "true");
    assert.equal(await panelChoice.evaluate(() => {
      const inside = (node: any) => {
        const box = node.getBoundingClientRect();
        return box.width > 0 && box.left >= 0 && box.right <= window.innerWidth && box.bottom <= window.innerHeight && box.top >= 0;
      };
      return document.documentElement.scrollWidth <= window.innerWidth &&
        Array.from(document.querySelectorAll(".attachment-menu, .browser-indicator, .composer-toolbar button")).every(inside);
    }), true);
    assert.equal(await tabAction.textContent(), "Stop sharing");
    assert.equal(await tabAction.evaluate((button: any) => button.scrollWidth <= button.clientWidth), true, "Stop sharing fits at 320px");
    await composerShot(panel, "panel-menu-320");
    await panel.keyboard.press("Escape");
    await panelChoice.waitFor({ state: "hidden" });
    await panel.emulateMedia({ colorScheme: "dark" });
    await inspectComposer(panel, frame, "panel-320");
    await panel.emulateMedia({ colorScheme: "light" });
    await panel.setViewportSize({ width: 360, height: 800 });
    await inspectComposer(panel, frame, "panel-360");
    const desktop = await plain.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1, colorScheme: "light", reducedMotion: "reduce" });
    const consoleTab = await desktop.newPage();
    consoleTab.setDefaultTimeout(15_000);
    await consoleTab.goto(`${base}/?agent=example`);
    await consoleTab.getByRole("button", { name: "Open Fix the example checkout layout" }).first().click();
    const webTools = consoleTab.getByRole("button", { name: "Add files and tools" });
    const webChoice = consoleTab.getByRole("menuitemcheckbox", { name: "Use Chrome", exact: true });
    const webOff = consoleTab.getByRole("button", { name: "Use Browser — turn off Chrome for new messages" });
    await webTools.waitFor();
    assert.equal(await webOff.count(), 0);
    assert.equal(await consoleTab.locator(".shared-chrome-chip").count(), 0);
    await composerShot(consoleTab, "web-idle-1280");
    await webTools.click();
    assert.equal(await webChoice.getAttribute("aria-checked"), "false");
    await composerShot(consoleTab, "web-menu-1280");
    await consoleTab.getByRole("menuitem", { name: "Browser options" }).click();
    await consoleTab.getByRole("menuitem", { name: "Chrome settings" }).waitFor();
    const composerDetail = await until("the conversation's shared tab count", async () => {
      const text = await consoleTab.locator(".browser-choice-detail strong").textContent();
      return text?.includes("1 tab") ? text : undefined;
    });
    await shot(consoleTab, "synthetic-console-browser-options-1280x900.png");
    await composerShot(consoleTab, "web-options-1280");
    await webChoice.click();
    await webOff.waitFor();
    await composerShot(consoleTab, "web-on-1280");
    await inspectComposer(consoleTab, consoleTab, "web-1280");
    await webOff.click();
    await consoleTab.setViewportSize({ width: 390, height: 844 });
    await webTools.waitFor();
    await composerShot(consoleTab, "web-idle-390");
    await webTools.click();
    await webChoice.waitFor();
    await composerShot(consoleTab, "web-menu-390");
    await webChoice.click();
    await webOff.waitFor();
    await shot(consoleTab, "synthetic-console-use-chrome-390x844.png");
    await composerShot(consoleTab, "web-on-390");
    await consoleTab.emulateMedia({ colorScheme: "dark" });
    await inspectComposer(consoleTab, consoleTab, "web-390");
    await desktop.close();

    // The agent's first turn in that conversation: BrowserStatus lists the shared tab before any browse; it is used only once selected.
    const prompt = "The checkout button looks clipped; take a look";
    const shareTurn = await liveTurnIn(shareThreadId, prompt, async () => {
      await frame.getByRole("combobox", { name: "Message" }).fill(prompt);
      const response = panel.waitForResponse(item => item.url() === `${base}/api/v1/threads/${shareThreadId}/composer-submissions`);
      await frame.getByRole("button", { name: "Send message" }).click();
      const submitted = await response;
      assert.equal(submitted.status(), 202);
      assert.equal(submitted.request().postDataJSON().browserMode, "shared");
      assert.equal(submitted.request().headers()["x-mono-browser-instance"], instance);
      return ((await submitted.json()) as { turn: { id: string } }).turn.id;
    });
    assert.equal(shareTurn.minted.status, "connected");
    const described = await (await fetch(new URL("/internal/v1/browser/status", ingress.url), {
      method: "POST", headers: { authorization: `Bearer ${shareTurn.minted.capability!}`, "content-type": "application/json" }, body: "{}",
    })).json() as { tabs: Array<{ url: string; shared: boolean; active: boolean; origin: string }> };
    const preBrowse = described.tabs.find((tab) => tab.url.startsWith(`${siteUrl}/layout`));
    const shareDriver = binary === undefined ? await cdpScriptDriver(shareTurn.minted.endpoint!) : await agentBrowserDriver(binary, root, shareTurn.minted.endpoint!, "ext-share");
    let agentView: ChromeExtensionResult["share"]["agent"];
    try {
      assert.ok((await shareDriver.run(["open", `${siteUrl}/own`])).ok);
      const listedForShare = await until("the shared tab in the agent's tab list", async () => {
        const tabs = ((await shareDriver.run(["tabs"])).data as { tabs?: Array<{ url: string }> } | null)?.tabs ?? [];
        return tabs.some((tab) => tab.url.startsWith(`${siteUrl}/layout`)) ? tabs : undefined;
      });
      const sharedIndex = listedForShare.findIndex((tab) => tab.url.startsWith(`${siteUrl}/layout`));
      const selected = await shareDriver.run(["tab", `t${String(sharedIndex + 1)}`]);
      assert.ok(selected.ok, `select the shared tab: ${selected.error}`);
      const selectedTitle = String(((await shareDriver.run(["title"])).data as { title?: string } | null)?.title);
      const after = await (await fetch(new URL("/internal/v1/browser/status", ingress.url), {
        method: "POST", headers: { authorization: `Bearer ${shareTurn.minted.capability!}`, "content-type": "application/json" }, body: "{}",
      })).json() as { tabs: Array<{ url: string; shared: boolean; active: boolean }> };
      agentView = {
        ownTabFirst: listedForShare[0]?.url.endsWith("/own") === true,
        sharedListed: sharedIndex > 0,
        selectedTitle,
        selectedNowOwn: after.tabs.some((tab) => tab.url.startsWith(`${siteUrl}/layout`) && !tab.shared),
      };
    } finally {
      await shareDriver.close().catch(() => undefined);
      shareTurn.finish();
    }

    // Another conversation's tab: the panel offers only Stop sharing there, and nothing moves.
    const checkoutTab = (await findTab(`${siteUrl}/checkout`))!;
    await activate(checkoutTab.id);
    const otherRow = await until("the other conversation's row", async () => {
      const text = (await tabText.textContent()) ?? "";
      return text.startsWith("Shared with “Compare") ? text : undefined;
    });
    const otherAction = await tabAction.isVisible() ? await tabAction.textContent() : null;
    await panelShot("synthetic-sidepanel-other-conversation-360x800.png");
    const checkoutAfter = (await findTab(`${siteUrl}/checkout`))!;
    // A page Chrome protects.
    const blankId = await worker.evaluate(async (windowId: number) => (await chrome.tabs.create({ url: "about:blank", windowId, active: true })).id, panelTab.windowId) as number;
    const restrictedRow = await until("the restricted row", async () => {
      const text = (await tabText.textContent()) ?? "";
      return text.startsWith("Chrome doesn't") ? text : undefined;
    });
    const restrictedAction = await tabAction.isVisible() ? await tabAction.textContent() : null;
    await panelShot("synthetic-sidepanel-restricted-360x800.png");
    await worker.evaluate(async (id: number) => { await chrome.tabs.remove(id); }, blankId);

    // 7c. A rich pick of the layout bug lands in this conversation's message, redacted.
    // Read back what the console uploaded (the request bodies are Blobs Playwright does not expose).
    const uploadUrls: string[] = [];
    const onUpload = (request: { method(): string; url(): string }): void => {
      if (request.method() === "PUT" && /\/api\/v1\/uploads\/[^/]+\/content$/u.test(request.url())) uploadUrls.push(request.url());
    };
    browser.on("requestfinished", onUpload);
    const uploadsSeen: string[] = [];
    const readUploads = async (): Promise<void> => {
      for (const url of uploadUrls.splice(0)) {
        const response = await fetch(url);
        const type = response.headers.get("content-type") ?? "";
        uploadsSeen.push(type.startsWith("image/") ? `binary ${type}` : await response.text());
      }
    };
    const chipsBefore = await chips.count();
    await layoutPage.bringToFront();
    await activate(layoutTab.id);
    const statusFrom = (await statusLog()).length;
    const pickOn = async (selector: string): Promise<void> => {
      const before = uploadsSeen.filter((body) => body.startsWith("# Picked element")).length;
      await layoutPage.click(selector, { modifiers: ["Alt"], position: { x: 12, y: 8 }, force: true });
      await until(`the note for ${selector}`, async () => {
        await readUploads();
        return uploadsSeen.filter((body) => body.startsWith("# Picked element")).length > before;
      }, 15_000)
        .catch(async (error: unknown) => {
          throw new Error(`${String(error)}; panel status ${JSON.stringify((await statusLog()).slice(-4))}; uploads ${String(uploadsSeen.length)} ${JSON.stringify(uploadsSeen.map((body) => body.slice(0, 40)))}; chips ${String(await chips.count())}; panels ${JSON.stringify((await snapshot() as unknown as { panels: unknown }).panels)}`);
        });
    };
    await pickOn("#save-order");
    await capture("synthetic-layout-page-1280x900.png");
    await pickOn("#receipt");
    await pickOn("#buyer");
    browser.off("requestfinished", onUpload);
    const notes = uploadsSeen.filter((body) => body.startsWith("# Picked element"));
    const [buttonNote = "", receiptNote = "", buyerNote = ""] = notes;
    await until("the pick chips", async () => await chips.count() >= chipsBefore + 6, 15_000).catch(() => undefined);
    const richStatus = (await statusLog()).slice(statusFrom).map((entry) => entry.text);
    await panelShot("synthetic-sidepanel-pick-details-360x800.png");
    const everything = notes.join("\n");
    if (shots) await writeFile(join(shots, "synthetic-pick-notes.md"), `${notes.join("\n---\n\n")}\n<!-- statuses: ${JSON.stringify(richStatus)} -->\n`);
    const richPick: ChromeExtensionResult["richPick"] = {
      flags: [...buttonNote.matchAll(/^- (Clipped by|Covered at its centre by) /gmu)].map((match) => match[1]!),
      source: /- Source hint: ` ([^`]+) ` — declared on its (\w+) by the page's development build \(react-dev-inspector\); not verified\./u.exec(buttonNote)?.slice(1).join(" on ") ?? "missing",
      undeclared: receiptNote.includes("- Source: not declared by this page."),
      styles: buttonNote.includes("```css") && buttonNote.includes("flex-shrink: 0;"),
      parentChain: buttonNote.includes("## Parent chain (nearest first)") && /1\. ` section\.card ` — .*display: flex.*overflow: hidden/u.test(buttonNote),
      leaked: ["Avery Example", "tok_example_0123456789abcdef0123456789", "example-receipt-token"].filter((secret) => everything.includes(secret)),
      redacted: receiptNote.includes("token=[redacted]") && buyerNote.includes('value="[redacted]"'),
      attachments: (await chips.count()) - chipsBefore,
      status: richStatus,
    };

    // A failed note PUT must leave no broken chip. Only an explicit retry
    // inserts the pair, via the same real panel/console bridge and adapter.
    const beforeRetry = await chips.count();
    await browser.route("**/api/v1/uploads/*/content", async (route) => {
      assert.equal(route.request().method(), "PUT");
      await route.fulfill({ status: 503, body: "Synthetic upload failure" });
    }, { times: 1 });
    await layoutPage.click("#receipt", { modifiers: ["Alt"], force: true });
    const retryPick = panel.locator("#retry-pick");
    await retryPick.waitFor();
    assert.equal(await chips.count(), beforeRetry);
    assert.equal(await frame.locator(".toast, .composer-browser[role=alert]").count(), 0);
    assert.match(await panelStatus.getAttribute("aria-label") ?? "", /could not attach/iu);
    await panelShot("synthetic-sidepanel-retry-360x800.png");
    await composerShot(panel, "panel-pick-retry-360");
    await retryPick.evaluate((button) => { (button as unknown as { click(): void }).click(); });
    await until("the explicitly retried pick", async () => await chips.count() === beforeRetry + 2);
    assert.equal(await frame.locator(".attachment-chip.is-error").count(), 0);

    // 7d. Stop sharing, exactly that tab: the agent keeps its own.
    await activate(layoutTab.id);
    await until("Stop sharing on the shared tab", async () => await tabAction.getAttribute("data-kind") === "unshare" && (await tabText.textContent())?.startsWith("Shared with this conversation") === true);
    await tabAction.evaluate((button) => { (button as unknown as { click(): void }).click(); });
    const ungrouped = await until("the tab to leave the group", async () => (await findTab(`${siteUrl}/layout`))?.groupId === -1).catch(() => false);
    const ownTab = await findTab(`${siteUrl}/own`);
    const relayAfterStop = await until("the relay to drop the shared tab", async () => {
      const found = await relayGroup(shareThreadId);
      return found !== undefined && found.sharedTabCount === 0 ? found : undefined;
    }).catch(() => undefined);
    const share: ChromeExtensionResult["share"] = {
      offered,
      groupTitle: shareGroup.title,
      origin: shareOrigin,
      sameWindow: shareGroup.windowId === panelTab.windowId,
      relay: { tabCount: relayAfterShare.tabCount, sharedTabCount: relayAfterShare.sharedTabCount, agentConnected: relayAfterShare.agentConnected },
      composerDetail,
      beforeFirstBrowse: { shared: preBrowse?.shared === true, active: preBrowse?.active === true },
      agent: agentView,
      otherConversation: { row: otherRow, action: otherAction, groupKept: checkoutAfter.groupId === checkoutTab.groupId && checkoutTab.groupId !== -1 },
      restricted: { row: restrictedRow, action: restrictedAction },
      stopped: { ungrouped: ungrouped === true, agentTabKept: ownTab !== null && ownTab.groupId === layoutTab.groupId, sharedTabCount: relayAfterStop?.sharedTabCount ?? -1 },
    };

    const beforeNotes = dispatches.length;
    const brief = await checkNotesPanel(panel, layoutPage, shots);
    assert.equal(dispatches.length, beforeNotes);
    assert.equal((await findTab(`${siteUrl}/layout`))?.groupId, -1);

    // 7e. A fresh panel port and an explicitly grouped fixture page.
    await worker.evaluate(async ({ id, groupId }) => { await chrome.tabs.group({ tabIds: [id], groupId }); },
      { id: layoutTab.id, groupId: layoutTab.groupId });
    await layoutPage.bringToFront();
    await activate(layoutTab.id);
    await until("the layout page overlay", async () => (await contentState(layoutPage))?.overlay.owned);
    const inputTurn = await liveTurnIn(shareThreadId, "Check the heading", async () => {
      const response = panel.waitForResponse(item => item.url() === `${base}/api/v1/threads/${shareThreadId}/composer-submissions`);
      await frame.getByRole("button", { name: "Send message" }).click();
      const submitted = await response;
      assert.equal(submitted.status(), 202);
      const body = submitted.request().postDataJSON();
      assert.equal(body.browserMode, "shared");
      assert.equal(body.text, "Check the heading");
      assert.equal(body.attachmentIds.length, brief.count);
      assert.deepEqual(body.attachmentIds.slice(-2), brief.ids);
      return ((await submitted.json()) as { turn: { id: string } }).turn.id;
    });
    assert.equal(dispatches.length, beforeNotes + 1);
    const sentFiles = (dispatches.at(-1) as { attachments?: { mimeType: string }[] }).attachments;
    assert.equal(sentFiles?.length, brief.count);
    assert.deepEqual(sentFiles?.slice(-2).map(file => file.mimeType), ["text/markdown", "image/png"]);
    const inputDriver = await cdpScriptDriver(inputTurn.minted.endpoint!);
    try {
      const tabs = await until("the grouped layout in the scripted client", async () => {
        const listed = (await inputDriver.run(["tabs"])).data as { tabs?: Array<{ url: string }> } | null;
        return listed?.tabs?.some(tab => tab.url.startsWith(`${siteUrl}/layout`)) ? listed.tabs : undefined;
      });
      const index = tabs.findIndex(tab => tab.url.startsWith(`${siteUrl}/layout`));
      const selected = await inputDriver.run(["tab", `t${index + 1}`]);
      assert.ok(selected.ok, selected.error);
      await checkPageLease(panel, layoutPage, layoutTab.id, base, shareThreadId, inputDriver, shots);
    } finally {
      await inputDriver.close();
      inputTurn.finish();
    }
    await worker.evaluate(async id => { await chrome.tabs.ungroup([id]); }, layoutTab.id);

    // 8. D1: the console serves the build for "Load unpacked"; the zip carries the pinned key.
    const pkg = await (await fetch(`${base}/api/v1/browser/extension-package`)).json() as { available: boolean; id: string };
    const zip = Buffer.from(await (await fetch(`${base}/api/v1/browser/extension-package/download`)).arrayBuffer());
    const unpacked = unzip(zip, ["mono-agent-for-chrome/manifest.json"]);
    const zipManifest = JSON.parse(String(unpacked.files["mono-agent-for-chrome/manifest.json"])) as { key: string };
    // Connect Chrome in Settings, on this computer, against the live relay
    // and the built extension: the connection the page shows is the relay's,
    // and the test is one real probe round trip (no tab, no debugger). No
    // screenshot here: this page shows this machine's real folder path.
    const settings = await plain.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1, colorScheme: "light", reducedMotion: "reduce" });
    const settingsTab = await settings.newPage();
    settingsTab.setDefaultTimeout(15_000);
    await settingsTab.goto(`${base}/?agent=example&settings=chrome-extension`);
    const connectState = settingsTab.locator(".connect-chrome-state");
    await until("Settings to show the relay's connection", async () => /^Connected/u.test(await connectState.textContent() ?? ""));
    const packageInfo = await (await fetch(`${base}/api/v1/browser/extension-package`)).json() as { local: boolean; directory: string | null };
    await settingsTab.getByText("Set-up steps", { exact: true }).click();
    const folderShown = packageInfo.directory !== null && await settingsTab.getByText(packageInfo.directory, { exact: true }).isVisible();
    const browserShape = async () => await worker.evaluate(async () => ({
      tabs: (await chrome.tabs.query({})).length,
      attached: (await chrome.debugger.getTargets()).filter((target: { attached: boolean }) => target.attached).length,
    }));
    const beforeTest = await browserShape();
    await settingsTab.getByRole("button", { name: "Test connection" }).click();
    const checks = settingsTab.getByRole("list", { name: "Connection test" });
    await checks.waitFor();
    const testLines = (await checks.locator("li").allInnerTexts()).map((line) => line.replace(/\d+ ms/u, "<n> ms"));
    const afterTest = await browserShape();
    const remoteInfo = await new Promise<string>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port: Number(new URL(base).port), path: "/api/v1/browser/extension-package", headers: { host: `${hostname()}:${new URL(base).port}` } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      });
      req.on("error", reject);
      req.end();
    });
    const connectChrome: ChromeExtensionResult["connectChrome"] = {
      local: packageInfo.local, folderShown, state: (await connectState.textContent()) ?? "",
      summary: await settingsTab.getByText(/^mono-agent for Chrome [\d.]+ · protocol 1 · Chrome on /u).first().isVisible(),
      test: testLines, tabsUnchanged: afterTest.tabs === beforeTest.tabs, debuggerUnchanged: afterTest.attached <= beforeTest.attached,
      remoteHidesFolder: packageInfo.directory !== null && !remoteInfo.includes(packageInfo.directory) && /"local":false/u.test(remoteInfo),
    };
    await settings.close();

    // 9. Chrome leaves: the agent gets the explicit error, and a new turn is told shared Chrome is off.
    await worker.evaluate(() => (globalThis as unknown as { monoAgentHost: { connection: { stop(): void } } }).monoAgentHost.connection.stop());
    await until("the relay to see Chrome leave", async () => !(await status()).connected);
    const gone = await agent.run(["title"]);
    const second = await fetch(`${base}/api/v1/threads/${turn.threadId}/composer-submissions`, {
      method: "POST", headers: { "content-type": "application/json", origin: base, "X-Mono-Browser-Instance": instance },
      body: JSON.stringify({ browserMode: "shared", submissionId: crypto.randomUUID(), text: "Check the example order page" }),
    });
    assert.equal(second.status, 409);
    const refusal = (await second.json() as { error: { code: string } }).error.code;
    await worker.evaluate(() => (globalThis as unknown as { monoAgentHost: { connection: { ensure(): Promise<void> } } }).monoAgentHost.connection.ensure());
    const reconnected = await until("the extension to reconnect", async () => (await status()).connected);

    // 10. D2: archiving the conversation greys its group and keeps the tabs.
    turn.finish();
    await until("the turn to finish", async () => {
      const detail = await (await fetch(`${base}/api/v1/threads/${turn.threadId}`)).json() as { thread: { runState: { status: string } } };
      return detail.thread.runState.status !== "running";
    });
    const patched = await fetch(`${base}/api/v1/threads/${turn.threadId}`, {
      method: "PATCH", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ archived: true }),
    });
    assert.equal(patched.status, 200, await patched.clone().text());
    const archived = await until("the grey group", async () => {
      const [found] = await worker.evaluate(async (title) => Promise.all((await chrome.tabGroups.query({ title })).map(async (item: ChromeGroup) => ({
        color: item.color, tabs: (await chrome.tabs.query({ groupId: item.id })).length,
      }))), group.title);
      return found?.color === "grey" ? found : undefined;
    });

    // 11. R4: a console that never says it is ready (here: nothing listens) gets the fallback.
    await worker.evaluate(async () => { await chrome.storage.local.set({ consoleUrl: "http://127.0.0.1:9" }); });
    const stale = await browser.newPage();
    await stale.setViewportSize({ width: 400, height: 800 });
    const fallbackStarted = Date.now();
    await stale.goto(`chrome-extension://${ID}/sidepanel.html`);
    await stale.getByRole("heading", { name: "Open the console in a tab to finish updating" }).waitFor({ timeout: 10_000 });
    const fallbackAfterMs = Date.now() - fallbackStarted;
    await shot(stale, "synthetic-sidepanel-update-fallback-400x800.png");

    const result = {
      extensionId: ID,
      driver: agent.kind,
      group: { title: group.title, color: group.color, urls: group.urls.map((url) => url.replace(siteUrl, "<site>")) },
      agentTitle,
      popup: { origin: popup.origin, grouped: popupGrouped },
      overlayWhileAgentDrives: { driver: overlay.driver, cursor: overlay.cursor !== null, shownInPage: inPage?.shown ?? [] },
      takeover: {
        relayDriver, agentPaused, handedBack, agentResumed: resumed.ok,
      },
      handoff: handoffOutcomes,
      sharedTab: {
        origin: sharedOrigin,
        listedAfterOwn: listed.length === 2 && listed[0]!.url.endsWith("/checkout") && listed[1]!.url.endsWith("/shared"),
        activeStayed: activeUrl.endsWith("/checkout"),
      },
      consoleView: consoleViewResult,
      reattach: { detached, commandAfter: afterDetach.ok, attachedAgain },
      pick: { attachments, pageClickSuppressed, toggleAttachments },
      share,
      richPick,
      pickStatus,
      download: { available: pkg.available && pkg.id === ID, zipId: chromeExtensionIdFromManifestKey(zipManifest.key), files: unpacked.names.map((name) => name.replace("mono-agent-for-chrome/", "")).sort() },
      connectChrome,
      disconnect: {
        agentError: !gone.ok && /401|closed|disconnect|revoked|CDP connect failed/iu.test(gone.error),
        mint: refusal, reconnected,
      },
      archived: { color: archived.color, tabsKept: archived.tabs === 2 },
      readyFallback: fallbackAfterMs >= 4_500 && fallbackAfterMs < 10_000,
    } satisfies ChromeExtensionResult;
    if (shots) await writeFile(join(shots, "chrome-extension-e2e.json"), `${JSON.stringify(result, null, 2)}\n`);
    return result;
  } finally {
    await driver?.close().catch(() => undefined);
    for (const stream of held.splice(0)) {
      try { stream.close(); } catch { /* finished */ }
    }
    await browser.close();
    await plain.close();
    await server.stop();
    await new Promise<void>((resolve) => site.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
};
