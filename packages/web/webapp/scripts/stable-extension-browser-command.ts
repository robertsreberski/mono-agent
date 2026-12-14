/// <reference types="@vitest/browser/providers/playwright" />

import { strict as assert } from "node:assert";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserContext, Page, Worker } from "playwright";
import type { BrowserCommand } from "vitest/node";
import { CHROME_EXTENSION_ID, chromeExtensionIdFromManifestKey } from "../../src/browser-extension.js";

/**
 * One throwaway profile, one fixed folder. A is the built extension; B/C change
 * only a CSS comment and the resulting stamps. A fixture host supplies bytes
 * and a private home; the built console does the publication and serves the
 * real relay. No app, real publication authority, or agent endpoint.
 *
 * CDP substitutes only for the native Load unpacked picker. The first card ↻
 * makes that unpacked install persistent across launches. Panels are tabs, not
 * the native dock; this does not assert session restoration or automatic
 * updates. See chrome-extension-browser-command.ts for the flat CLI smoke.
 */
const ID = CHROME_EXTENSION_ID;
/** Every host name fails to resolve except the 127.0.0.1 literal the fixtures listen on. */
const RESOLVER_RULES = "MAP * ~NOTFOUND , EXCLUDE 127.0.0.1";
const RELOAD_STEPS = "Open chrome://extensions and press ↻ (Reload) on the mono-agent for Chrome card.";
const DRAFT = "An unsent example draft";

// Callbacks passed to `evaluate` run in the page or the extension's worker; this config is type-checked without the DOM.
/* eslint-disable @typescript-eslint/no-explicit-any */
declare const chrome: any;
declare const document: any;
declare const window: any;
declare const MutationObserver: any;
/* eslint-enable @typescript-eslint/no-explicit-any */

interface BuildFile { readonly name: string; readonly data: Uint8Array }
/** The built identity functions (`dist/browser-extension-build.js`). */
interface BuildIdentity {
  readonly EXTENSION_BUILD_PLACEHOLDER: string;
  stampExtensionBuild(files: readonly BuildFile[]): { readonly build: string; readonly files: BuildFile[] };
  verifyExtensionBuild(files: readonly BuildFile[]): { readonly ok: true; readonly build: string } | { readonly ok: false; readonly reason: string };
}
interface Variant { readonly label: "A" | "B" | "C"; readonly build: string; readonly files: ReadonlyMap<string, Buffer>; readonly dir: string }
interface ConsoleHandle { readonly port: number; stop(): Promise<void> }
interface RelayCopy { readonly build?: string; readonly layout?: string; readonly connectedAt: string; readonly version: string }
interface PanelState { readonly guidance: string | null; readonly consoleFramed: boolean; readonly inert: boolean; readonly blocked: boolean }
interface OptionsView { readonly reload: boolean; readonly status: string; readonly text: string }

/** Wait for an observable state, bounded; it never repeats an action. */
async function until<T>(label: string, read: () => Promise<T | undefined | false>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined && value !== false) return value;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const swap = (data: Uint8Array, from: string, to: string): Buffer =>
  Buffer.from(Buffer.from(data).toString("latin1").split(from).join(to), "latin1");

/** The flat build in `dir`: its regular files by name. */
async function readFlat(dir: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((left, right) => (left.name < right.name ? -1 : 1))) {
    assert.ok(entry.isFile(), "flat build contains only regular files");
    files.set(entry.name, await readFile(join(dir, entry.name)));
  }
  return files;
}

/** Another valid build of the same code and manifest: one fixture comment more in `panel.css`, stamped afresh. */
function derive(identity: BuildIdentity, base: ReadonlyMap<string, Buffer>, baseBuild: string, label: string): { readonly build: string; readonly files: Map<string, Buffer> } {
  assert.ok(base.has("panel.css"), "the built extension has panel.css");
  const unstamped = [...base].map(([name, data]): BuildFile => {
    const placeholder = swap(data, baseBuild, identity.EXTENSION_BUILD_PLACEHOLDER);
    return { name, data: name === "panel.css" ? Buffer.concat([placeholder, Buffer.from(`\n/* Fixture build ${label}: the same code, other bytes. */\n`)]) : placeholder };
  });
  const stamped = identity.stampExtensionBuild(unstamped);
  const files = new Map(stamped.files.map((file) => [file.name, Buffer.from(file.data)]));
  const verified = identity.verifyExtensionBuild([...files].map(([name, data]) => ({ name, data })));
  assert.ok(verified.ok && verified.build === stamped.build, `fixture build ${label} verifies`);
  return { build: stamped.build, files };
}

type Folder = { readonly offers: string; readonly folder: string };

/** Exact names, owner, modes and bytes. Chromium must not leave even a new directory in a generation. */
async function checkFolder(home: string, variants: Variant[], pointer: Buffer): Promise<void> {
  const uid = process.getuid!();
  const check = async (parent: string, name: string, contents: string[] | Buffer | null) => {
    const path = join(parent, name);
    const info = await lstat(path);
    assert.equal(info.uid, uid, name);
    if (Array.isArray(contents)) {
      assert.ok(info.isDirectory(), name);
      assert.equal(info.mode & 0o777, 0o700, name);
      assert.deepEqual((await readdir(path)).sort(), contents.sort(), name);
    } else {
      assert.ok(info.isFile() && info.nlink === 1, name);
      assert.equal(info.mode & 0o777, 0o600, name);
      if (contents) assert.ok(contents.equals(await readFile(path)), name);
    }
    return path;
  };
  const mono = await check(home, ".mono-agent", ["extensions"]);
  const extensions = await check(mono, "extensions", [".chrome-publication", "chrome"]);
  const state = await check(extensions, ".chrome-publication", ["lock.sqlite", "record.json"]);
  await check(state, "lock.sqlite", null);
  await check(state, "record.json", null);
  const stable = await check(extensions, "chrome", ["manifest.json", "b"]);
  await check(stable, "manifest.json", pointer);
  const builds = await check(stable, "b", variants.map(({ build }) => build));
  for (const { build, files } of variants) {
    const dir = await check(builds, build, [...files.keys()]);
    for (const [name, data] of files) await check(dir, name, data);
  }
}

export const checkStableExtensionReload: BrowserCommand<[]> = async (context) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  const { chromium } = await import("playwright");
  const { startWebServer } = await import(/* @vite-ignore */ new URL("../../dist/server.js", import.meta.url).href);
  const identity = await import(/* @vite-ignore */ new URL("../../dist/browser-extension-build.js", import.meta.url).href) as BuildIdentity;
  const { stableRootManifest } = await import(/* @vite-ignore */ new URL("../../dist/browser-extension-publisher.js", import.meta.url).href) as {
    stableRootManifest(flat: Uint8Array, build: string, names: ReadonlySet<string>): Buffer;
  };
  const builtDir = fileURLToPath(new URL("../../extension/dist/", import.meta.url));
  const staticDir = fileURLToPath(new URL("../dist/", import.meta.url));

  // Private scratch: the fixture home, the three flat builds, the console's state and the profile. It and nothing else is removed at the end.
  // On the hosted Linux runner keep Chromium's temporary socket path short.
  const scratch = process.env.RUNNER_TEMP || fileURLToPath(new URL("../node_modules/.cache/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const cache = await realpath(scratch);
  const prefix = join(cache, "stable-");
  const root = await mkdtemp(prefix);
  const siteHosts: string[] = [];
  const site = createHttpServer((req, res) => {
    siteHosts.push(String(req.headers.host ?? ""));
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(`<!doctype html><title>Example</title><button onclick="this.textContent='Clicked'">Example button</button>`);
  });
  let server: ConsoleHandle | undefined;
  let browser: BrowserContext | undefined;
  const close = async (): Promise<void> => {
    await browser?.close();
    browser = undefined;
  };

  try {
    const home = join(root, "home");
    await mkdir(home, { mode: 0o700 });
    const stable = join(home, ".mono-agent", "extensions", "chrome");
    const profile = join(root, "profile");
    const browserHome = join(root, "chromium");
    await mkdir(browserHome, { mode: 0o700 });

    // Three builds of one manifest.
    const built = await readFlat(builtDir);
    const verifiedBuilt = identity.verifyExtensionBuild([...built].map(([name, data]) => ({ name, data })));
    assert.ok(verifiedBuilt.ok, "the built extension verifies");
    const variants: Variant[] = [];
    for (const [label, made] of [
      ["A", { build: verifiedBuilt.build, files: built }],
      ["B", derive(identity, built, verifiedBuilt.build, "B")],
      ["C", derive(identity, built, verifiedBuilt.build, "C")],
    ] as const) {
      const dir = join(root, "builds", label);
      await mkdir(dir, { recursive: true });
      for (const [name, data] of made.files) await writeFile(join(dir, name), data);
      variants.push({ label, build: made.build, files: made.files, dir });
    }
    const [buildA, buildB, buildC] = variants as [Variant, Variant, Variant];
    const labelOf = (build: string | null | undefined): string => variants.find((variant) => variant.build === build)?.label ?? (build == null ? "none" : "unknown");
    const { key: manifestKey, version } = JSON.parse(String(built.get("manifest.json"))) as { key: string; version: string };
    assert.equal(new Set(variants.map(({ build }) => build)).size, variants.length, "distinct builds");
    for (const variant of variants) assert.ok(variant.files.get("manifest.json")!.equals(built.get("manifest.json")!), "same manifest");
    assert.equal(chromeExtensionIdFromManifestKey(manifestKey), ID, "the built manifest key yields the pinned id");

    // Fictional loopback fixtures: a page for content scripts, and an agent so the console has a conversation to write in.
    await new Promise<void>((resolve, reject) => site.once("error", reject).listen(0, "127.0.0.1", resolve));
    const sitePort = (site.address() as { port: number }).port;
    assert.notEqual(sitePort, 5050);
    const siteUrl = `http://127.0.0.1:${String(sitePort)}`;
    const agentRecord = {
      baseUrl: siteUrl,
      source: { schema: "agent-runtime.trace-source.v1", sourceId: "example", label: "Example Agent",
        artifactDir: join(root, "example"), pid: process.pid, status: "running", health: "running",
        startedAt: "2030-01-02T12:00:00.000Z", updatedAt: "2030-01-02T12:00:00.000Z", warnings: [] },
    };
    // Match the flat smoke's advertised readiness and intent so the verified
    // panel defaults to shared Chrome. No check, turn or grant is served.
    const browserCapability = { version: 1, instance: crypto.randomUUID(), sourceId: agentRecord.source.sourceId };
    const fetchImpl = async (input: string) => new URL(input).pathname === "/v1/info"
      ? Response.json({ schema: 1, label: agentRecord.source.label, model: "fixture/olive", pid: process.pid, startedAt: agentRecord.source.startedAt,
        capabilities: { attachments: true, browserReadiness: browserCapability, browserIntent: browserCapability } })
      : new Response(null, { status: 404 });

    let port = 0;
    const origin = () => `http://127.0.0.1:${String(port)}`;
    const published: Variant[] = [];
    let folderInode: bigint | undefined;
    const checkPublished = async () => {
      const current = published.at(-1)!;
      const { ino } = await lstat(stable, { bigint: true });
      folderInode ??= ino;
      assert.equal(ino, folderInode, "the stable directory was not replaced");
      await checkFolder(home, published, stableRootManifest(current.files.get("manifest.json")!, current.build, new Set(current.files.keys())));
    };
    /** A console start offering `variant` and publishing it into the fixture folder, as an update does; the folder as it reports it. */
    const startConsole = async (variant: Variant): Promise<Folder> => {
      await server?.stop();
      server = undefined;
      server = await startWebServer({
        port, host: "127.0.0.1", name: "Example Console", stateDir: join(root, "state"), voice: false, env: {},
        staticDir, extensionDir: variant.dir, discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [agentRecord], fetchImpl,
        stableExtension: { prepare: async () => ({ ok: true, authority: { home, confirm: async () => undefined }, files: variant.files }) },
      }) as ConsoleHandle;
      if (port !== 0) assert.equal(server.port, port);
      port = server.port;
      assert.notEqual(port, 5050);

      const pkg = await until(`the console to publish build ${variant.label}`, async () => {
        const answer = await (await fetch(`${origin()}/api/v1/browser/extension-package`, { signal: AbortSignal.timeout(5000) })).json() as {
          build: string | null; stableFolder: { status: string; build: string | null; path: string | null; reason: string | null };
        };
        return answer.stableFolder.status === "pending" ? undefined : answer;
      });
      assert.equal(pkg.stableFolder.status, "verified", pkg.stableFolder.reason ?? "publication");
      assert.equal(pkg.stableFolder.path, stable);
      assert.equal(pkg.build, variant.build);
      assert.equal(pkg.stableFolder.build, variant.build);
      published.push(variant);
      await checkPublished();
      return { offers: labelOf(pkg.build), folder: labelOf(pkg.stableFolder.build) };
    };

    await startConsole(buildA);
    const base = origin();
    const named = (text: string): string => text.split(base).join("<console>");
    const relay = async (): Promise<{ connected: boolean; extension: RelayCopy | null }> =>
      await (await fetch(`${base}/api/v1/browser/status`, { signal: AbortSignal.timeout(5000) })).json() as { connected: boolean; extension: RelayCopy | null };
    /** The relay's connection from a copy running `variant`, newer than `after`. */
    const connectedWith = async (variant: Variant, after: string | undefined, worker: Worker): Promise<RelayCopy> => await until(`the relay to see build ${variant.label}`, async () => {
      const status = await relay();
      const peer = status.extension;
      if (!status.connected || !peer || peer.connectedAt === after || peer.build !== variant.build) return undefined;
      // Status records hello before the worker gets welcome. The options
      // page takes a single snapshot, so wait for both sides first.
      if (!await worker.evaluate(() => (globalThis as unknown as { monoAgentHost: { connection: { connected: boolean } } }).monoAgentHost.connection.connected)) return undefined;
      assert.ok(peer.connectedAt);
      assert.equal(peer.version, version);
      assert.equal(peer.layout, "versioned");
      return peer;
    }, 30_000);

    const launch = async (): Promise<BrowserContext> => {
      browser = await chromium.launchPersistentContext(profile, {
        channel: "chromium", headless: true, viewport: { width: 1280, height: 900 }, colorScheme: "light", reducedMotion: "reduce",
        env: { HOME: browserHome, TMPDIR: root, TMP: root, TEMP: root,
          XDG_CONFIG_HOME: join(browserHome, "config"), XDG_CACHE_HOME: join(browserHome, "cache"), XDG_DATA_HOME: join(browserHome, "data") },
        ...(process.env.CHROME_EXTENSION_E2E_CHROMIUM === undefined ? {} : { executablePath: process.env.CHROME_EXTENSION_E2E_CHROMIUM }),
        // No --load-extension: the folder is installed into the profile once and Chrome keeps it there, as after Load unpacked.
        ignoreDefaultArgs: ["--disable-extensions"],
        args: ["--no-proxy-server", `--host-resolver-rules=${RESOLVER_RULES}`, "--enable-unsafe-extension-debugging", "--window-size=1280,900", "--force-device-scale-factor=1"],
      });
      browser.setDefaultTimeout(15_000);
      return browser;
    };

    /** Before installation, and once per restart, verify localhost cannot reach a decoy on the fixture server. */
    const isolation = async (target: BrowserContext) => {
      const page = await target.newPage();
      await page.goto(`${siteUrl}/isolation`);
      const probe = await page.evaluate(async (portNumber: number) => {
        const reach = async (url: string): Promise<boolean> => {
          try {
            // The fixture answers no-store; no-cors: reaching it is what counts, not reading it.
            await fetch(url, { mode: "no-cors" });
            return true;
          } catch {
            return false;
          }
        };
        // A failed WebSocket alone proves nothing: this HTTP decoy records any request reaching it.
        await new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`ws://localhost:${String(portNumber)}/probe`);
          const timer = setTimeout(() => reject(new Error("unsettled WebSocket probe")), 4000);
          ws.onerror = () => { clearTimeout(timer); resolve(); };
          ws.onopen = () => { ws.close(); reject(new Error("localhost WebSocket opened")); };
        });
        return { localhost: await reach(`http://localhost:${String(portNumber)}/probe`), loopback: await reach(`http://127.0.0.1:${String(portNumber)}/probe`) };
      }, sitePort);
      await page.close();
      const result = { ...probe, localhostRequests: siteHosts.filter((host) => !host.startsWith("127.0.0.1:")).length };
      assert.deepEqual(result, { localhost: false, loopback: true, localhostRequests: 0 }, "localhost blocked and loopback reached");
      return result;
    };

    const extensionsPage = async (target: BrowserContext): Promise<Page> => {
      const page = await target.newPage();
      await page.goto("chrome://extensions");
      await page.waitForFunction(() => typeof chrome !== "undefined" && chrome.developerPrivate !== undefined);
      // Developer mode through the page's own switch (it shows the card's ↻); Chrome keeps it in the profile.
      const on = async (): Promise<boolean> => (await page.evaluate(async () => await chrome.developerPrivate.getProfileConfiguration())).inDeveloperMode === true;
      if (!(await on())) {
        await page.locator("extensions-toolbar").locator("#devMode").click();
        await until("Developer mode", on);
      }
      return page;
    };
    const checkCard = async (page: Page): Promise<void> => {
      const all = await page.evaluate(async () => await chrome.developerPrivate.getExtensionsInfo({ includeDisabled: true, includeTerminated: true })) as
        Array<{ id: string; location: string; path?: string; state: string }>;
      const matching = all.filter((item) => item.id === ID);
      assert.equal(matching.length, 1, "one card for the pinned id");
      assert.equal(matching[0]!.location, "UNPACKED");
      assert.equal(matching[0]!.path, stable);
      assert.equal(matching[0]!.state, "ENABLED");
    };
    let clicks = 0;
    /** The ↻ on the extension's card, clicked as a user does: once per update, never retried. */
    const pressReload = async (page: Page): Promise<void> => {
      await checkCard(page);
      await page.bringToFront();
      await page.locator(`extensions-item#${ID}`).locator("#dev-reload-button").click();
      clicks += 1;
    };

    /** The worker of `variant`, at its own `b/<build>/` script, answering with its compiled build. */
    const workerOf = async (target: BrowserContext, variant: Variant): Promise<Worker> => {
      const url = `chrome-extension://${ID}/b/${variant.build}/background.js`;
      return await until(`the worker of build ${variant.label}`, async () => {
        for (const worker of [...target.serviceWorkers()].reverse()) {
          if (worker.url() !== url) continue;
          try {
            if (await worker.evaluate(() => (globalThis as unknown as { monoAgentHost?: { build: string } }).monoAgentHost?.build) === variant.build) return worker;
          } catch { /* a stopped worker */ }
        }
        return undefined;
      }, 30_000);
    };
    const runs = async (worker: Worker): Promise<string> =>
      labelOf(await worker.evaluate(() => (globalThis as unknown as { monoAgentHost: { build: string } }).monoAgentHost.build) as string);
    const address = async (worker: Worker): Promise<string> =>
      (await worker.evaluate(async () => (await chrome.storage.local.get("consoleUrl")).consoleUrl)) === base ? "kept" : "lost";

    /** An extension page of build `variant` (its own `b/<build>/` copy), and the build of the manifest Chrome loaded, read from it. */
    const extensionPage = async (target: BrowserContext, variant: Variant, file: "options.html" | "sidepanel.html"): Promise<{ page: Page; loaded: string }> => {
      const page = await target.newPage();
      if (file === "sidepanel.html") await page.setViewportSize({ width: 360, height: 800 });
      await page.goto(`chrome-extension://${ID}/b/${variant.build}/${file}`);
      const manifest = await page.evaluate(() => {
        const m = chrome.runtime.getManifest();
        return { script: String(m.background.service_worker), options: String(m.options_ui.page), panel: String(m.side_panel.default_path), content: m.content_scripts[0].js };
      });
      const prefix = manifest.script.slice(0, manifest.script.lastIndexOf("/") + 1);
      assert.deepEqual(manifest, { script: prefix + "background.js", options: prefix + "options.html", panel: prefix + "sidepanel.html", content: [prefix + "content.js"] });
      return { page, loaded: labelOf(/^b\/([0-9a-f]{64})\/$/u.exec(prefix)?.[1]) };
    };
    const optionsSays = async (page: Page, settled: (view: OptionsView) => boolean): Promise<OptionsView> => {
      return await until("the options page to settle", async () => {
        const view = await page.evaluate(() => ({
          reload: document.querySelector("#reload").hidden === false, text: String(document.querySelector("#reload").textContent ?? ""),
          status: String(document.querySelector("#status").textContent ?? ""),
        })) as OptionsView;
        return settled(view) ? { ...view, status: named(view.status) } : undefined;
      });
    };
    const connectedOptions = (view: OptionsView): boolean => !view.reload && view.status.startsWith("Connected");
    const panelState = async (page: Page): Promise<PanelState> => await page.evaluate((consoleBase: string) => {
      const frame = document.querySelector("#console");
      const reload = document.querySelector("#reload");
      return {
        guidance: reload.hidden ? null : String(document.querySelector("#reload-title").textContent ?? ""),
        consoleFramed: !frame.hidden && frame.getAttribute("src") === consoleBase + "/?embed=sidepanel",
        blocked: frame.hidden && [null, "about:blank"].includes(frame.getAttribute("src")) && document.querySelector("#pick").disabled && document.querySelector("#tab-action").hidden,
        inert: frame.hasAttribute("inert"),
      };
    }, base);
    const panelFramed = async (page: Page, label: string): Promise<string> => await until(`the side panel of build ${label} to frame the console`, async () => {
      const state = await panelState(page);
      return state.guidance === null && state.consoleFramed && !state.inert ? "framed" : undefined;
    });
    // A narrow panel opens on the dashboard. Bootstrap selection alone
    // leaves the chat region inert, even if a thread's already selected.
    const openConversation = async (page: Page, build: "A" | "B") => {
      const embed = page.frameLocator("#console");
      const message = embed.getByRole("combobox", { name: "Message" });
      const shared = embed.getByRole("button", { name: "Use Browser — turn off Chrome for new messages", exact: true });
      const deadline = Date.now() + 15_000;
      const remaining = () => Math.max(1, deadline - Date.now());
      let step = "open thread";
      try {
        await embed.getByRole("button", { name: "Open New conversation", exact: true }).click({ timeout: remaining() });
        step = "visible composer";
        await message.waitFor({ timeout: remaining() });
        step = "shared Chrome selected";
        await shared.waitFor({ timeout: remaining() });
      } catch {
        // Bounded flags only: never dump the frame, URLs, draft, or bootstrap.
        const flags = await embed.locator("html").evaluate(() => ({
          embedded: document.documentElement.dataset.embed === "sidepanel",
          threadRow: !!document.querySelector(".thread-trigger"), chatOpen: !!document.querySelector(".chat-region.is-open"),
          pending: !!document.querySelector(".browser-pending"), selected: !!document.querySelector(".browser-indicator"),
        }), undefined, { timeout: 1_000 }).catch(() => ({ inaccessible: true }));
        throw new Error(`Panel ${build}: ${step} failed ${JSON.stringify(flags)}`);
      }
      return { message, shared, send: embed.getByRole("button", { name: "Send message", exact: true }) };
    };
    const panelGuidance = async (page: Page): Promise<PanelState> => await until("the side panel to say what to do", async () => {
      const state = await panelState(page);
      if (state.guidance === null) return undefined;
      assert.ok(state.blocked, "no framed console, Pick or Share on refusal");
      assert.equal(page.frames().some((frame) => frame.url().startsWith(base)), false);
      return state;
    }, 15_000);
    /** Ask the content script in the tab showing `url` which build it runs, the way the worker itself does. */
    const contentOf = async (worker: Worker, url: string): Promise<string | undefined> => {
      const answer = await worker.evaluate(async (target: string) => {
        const tab = (await chrome.tabs.query({})).find((item: { url?: string }) => item.url === target);
        if (tab?.id === undefined) return undefined;
        const build = (globalThis as unknown as { monoAgentHost: { build: string } }).monoAgentHost.build;
        try {
          return await chrome.tabs.sendMessage(tab.id, { type: "worker.ping", build }, { frameId: 0 }) as { build: string; active: boolean };
        } catch {
          return undefined;
        }
      }, url) as { build: string; active: boolean } | undefined;
      return answer?.active === true ? labelOf(answer.build) : undefined;
    };
    const openTab = async (target: BrowserContext, path: string): Promise<Page> => {
      const page = await target.newPage();
      await page.goto(`${siteUrl}${path}`);
      return page;
    };
    const openSettings = async (target: BrowserContext): Promise<Page> => {
      const page = await target.newPage();
      await page.goto(`${base}/?agent=example&settings=chrome-extension`);
      return page;
    };
    const settingsSay = async (page: Page, state: RegExp, note?: string): Promise<{ state: string; noted: boolean }> => await until(`Settings to say ${String(state)}`, async () => {
      const shown = (await page.locator(".connect-chrome-state").textContent()) ?? "";
      if (!state.test(shown)) return undefined;
      const noted = note === undefined || await page.getByText(note, { exact: true }).first().isVisible();
      return noted ? { state: shown, noted } : undefined;
    }, 30_000);

    // 1. Build A in the folder, installed once, connected to the fixture console through its own options page.
    let target = await launch();
    const isolationResult = await isolation(target);
    let extensions = await extensionsPage(target);
    const installer = await target.browser()!.newBrowserCDPSession();
    try {
      const installed = await installer.send("Extensions.loadUnpacked", { path: stable });
      assert.equal(installed.id, ID);
    } finally { await installer.detach(); }
    const workerA = await workerOf(target, buildA);
    await checkCard(extensions);
    const optionsA = await extensionPage(target, buildA, "options.html");
    await optionsA.page.waitForFunction(() => document.querySelector("#console-url").value !== "");
    await optionsA.page.locator("#console-url").fill(base);
    await optionsA.page.getByRole("button", { name: "Save" }).click();
    const relayA = await connectedWith(buildA, undefined, workerA);
    const optionsAView = await optionsSays(optionsA.page, connectedOptions);
    const firstWorker = await runs(workerA);
    const addressA = await address(workerA);
    const before = await openTab(target, "/before");
    const contentA = await until("the content script of build A", async () => await contentOf(workerA, `${siteUrl}/before`));
    const created = await fetch(`${base}/api/v1/threads`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceId: "example" }), signal: AbortSignal.timeout(5000),
    });
    assert.equal(created.status, 201);
    const panelA = await extensionPage(target, buildA, "sidepanel.html");
    const panelAReady = await panelFramed(panelA.page, "A");
    await openConversation(panelA.page, "A");

    // 2. The console updates to B while Chrome runs A: nothing reloads by itself; pages of B are refused by worker A.
    await checkPublished();
    const consoleB = await startConsole(buildB);
    const relayStale = await connectedWith(buildA, relayA.connectedAt, workerA);
    const workerBefore = await runs(workerA);
    const newerOptions = await extensionPage(target, buildB, "options.html");
    const newerOptionsView = await optionsSays(newerOptions.page, (view) => view.reload);
    const newerPanel = await extensionPage(target, buildB, "sidepanel.html");
    const newerPanelState = await panelGuidance(newerPanel.page);
    await newerPanel.page.close();
    await newerOptions.page.close();
    const settingsPage = await openSettings(target);
    const reloadRequired = await settingsSay(settingsPage, /^Connected · reload required$/u);
    const reloadAsked = await settingsPage.getByRole("region", { name: "Needs attention" }).getByText("Reload required.", { exact: true }).isVisible();

    // 3. One ↻ on the card: build B everywhere, the saved address kept, the earlier panel unable to act.
    // The refused new panel must not replace the real one. Arm an A pick;
    // its old handler must not swallow even a single ordinary click after ↻.
    await panelA.page.bringToFront();
    await panelA.page.locator("#pick").click();
    await panelA.page.locator('#pick[aria-pressed="true"]').waitFor();
    await before.locator("mono-agent-overlay").waitFor({ state: "attached" });
    const clicksBeforeB = clicks;
    await pressReload(extensions);
    const workerB = await workerOf(target, buildB);
    const relayB = await connectedWith(buildB, relayStale.connectedAt, workerB);
    await checkCard(extensions);
    const earlierPanel = await until("the earlier side panel to stop", async () => {
      if (panelA.page.isClosed()) return { outcome: "closed", consoleFramed: false };
      const state = await panelState(panelA.page);
      return state.guidance !== null && state.blocked ? { outcome: state.guidance, consoleFramed: state.consoleFramed } : undefined;
    }, 15_000);
    const existingTab = await until("the existing tab's content script of build B", () => contentOf(workerB, before.url()));
    await before.bringToFront();
    await before.getByRole("button").click();
    await before.locator("mono-agent-overlay").waitFor({ state: "detached" });
    const pageClick = await before.getByRole("button").textContent();
    await openTab(target, "/after-reload");
    const newTabB = await until("a new tab's content script of build B", async () => await contentOf(workerB, `${siteUrl}/after-reload`));
    const optionsB = await extensionPage(target, buildB, "options.html");
    const optionsBView = await optionsSays(optionsB.page, connectedOptions);
    await settingsPage.bringToFront();
    const upToDateB = await settingsSay(settingsPage, /^Connected$/u, "Up to date with this console.");
    await settingsPage.close();
    const reload = {
      clicks: clicks - clicksBeforeB, loaded: optionsB.loaded, worker: await runs(workerB),
      relay: { build: labelOf(relayB.build), layout: relayB.layout ?? null, fresh: relayB.connectedAt !== relayStale.connectedAt }, address: await address(workerB),
      options: { reload: optionsBView.reload, status: optionsBView.status },
      content: { existingTab, newTab: newTabB, pageClick },
      earlierPanel,
      settings: { state: upToDateB.state, upToDate: upToDateB.noted },
    };

    // 4. The worker stops for a moment under an open panel with an unsent draft: kept but inert, nothing sent, then resumed.
    const panelB = await extensionPage(target, buildB, "sidepanel.html");
    await panelFramed(panelB.page, "B");
    const { message, shared, send } = await openConversation(panelB.page, "B");
    let submitted = 0;
    panelB.page.on("request", (request) => {
      if (request.method() === "POST" && /\/(?:composer-submissions|turns)$/u.test(new URL(request.url()).pathname)) submitted += 1;
    });
    await message.fill(DRAFT);
    const sendable = async () => await shared.isVisible() && await send.isVisible() && await send.isEnabled();
    await until("a sendable shared Chrome draft", sendable);
    await message.focus();
    const box = await send.boundingBox();
    assert.ok(box);
    // Observe hit testing inside the disconnect itself, not a Playwright click
    // (which would wait for inert to lift and then submit the message).
    await panelB.page.evaluate(({ x, y }) => {
      const frame = document.querySelector("#console");
      const sendReachable = () => document.elementFromPoint(x, y) === frame;
      if (!sendReachable() || document.activeElement !== frame) throw new Error("Expected a focused and actionable frame before disconnect");
      const seen: boolean[] = [];
      let loads = 0;
      let blocked = true;
      new MutationObserver(() => {
        const suspended = frame.hasAttribute("inert");
        seen.push(suspended);
        if (suspended) blocked &&= !sendReachable() && document.activeElement !== frame;
      }).observe(frame, { attributes: true, attributeFilter: ["inert"] });
      frame.addEventListener("load", () => { loads += 1; });
      window.monoAgentTransient = () => ({ seen: [...seen], loads, blocked });
    }, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
    const relayBeforeStop = (await relay()).extension?.connectedAt;
    assert.ok(relayBeforeStop);
    const stopper = await target.newCDPSession(panelB.page);
    try {
      await stopper.send("ServiceWorker.enable");
      await stopper.send("ServiceWorker.stopAllWorkers");
    } finally {
      await stopper.detach();
    }
    const suspension = await until("the panel to suspend and resume", async () => {
      const seen = await panelB.page.evaluate(() => window.monoAgentTransient()) as { seen: boolean[]; loads: number; blocked: boolean };
      const state = await panelState(panelB.page);
      return seen.seen.includes(true) && seen.seen.at(-1) === false && state.guidance === null && !state.inert ? seen : undefined;
    }, 30_000);
    const relayAfterStop = await connectedWith(buildB, relayBeforeStop, await workerOf(target, buildB));
    await until("the shared Chrome draft to be sendable again", sendable);
    const transient = {
      suspended: suspension.seen.includes(true), resumed: suspension.seen.at(-1) === false, draftKept: await message.inputValue() === DRAFT,
      sendBlocked: suspension.blocked, reframed: suspension.loads > 0, submitted,
      relay: { build: labelOf(relayAfterStop.build), fresh: relayAfterStop.connectedAt !== relayBeforeStop },
    };

    // 5. A cold restart after that ↻, with nothing new published: build B again, without another click.
    await close();
    const clicksBeforeRestart = clicks;
    target = await launch();
    await isolation(target);
    extensions = await extensionsPage(target);
    await checkCard(extensions);
    const workerRestarted = await workerOf(target, buildB);
    const relayRestarted = await connectedWith(buildB, relayAfterStop.connectedAt, workerRestarted);
    const optionsRestarted = await extensionPage(target, buildB, "options.html");
    const optionsRestartedView = await optionsSays(optionsRestarted.page, connectedOptions);
    const coldRestart = {
      clicks: clicks - clicksBeforeRestart, loaded: optionsRestarted.loaded, worker: await runs(workerRestarted),
      relay: { build: labelOf(relayRestarted.build), fresh: relayRestarted.connectedAt !== relayAfterStop.connectedAt }, address: await address(workerRestarted),
      options: { reload: optionsRestartedView.reload, status: optionsRestartedView.status },
    };

    // 6. The console updates to C while Chrome is closed. Chrome starts: its pages ask for ↻, and one click runs C.
    await close();
    await checkPublished();
    const consoleC = await startConsole(buildC);
    target = await launch();
    await isolation(target);
    extensions = await extensionsPage(target);
    const optionsCBefore = await extensionPage(target, buildC, "options.html");
    const optionsCBeforeView = await optionsSays(optionsCBefore.page, (view) => view.reload && view.text.includes(RELOAD_STEPS));
    await optionsCBefore.page.close();
    const panelC = await extensionPage(target, buildC, "sidepanel.html");
    const panelCState = await panelGuidance(panelC.page);
    await panelC.page.close();
    const relayBeforeClick = await relay();
    const workersBeforeClick = target.serviceWorkers().filter((worker) => worker.url().startsWith(`chrome-extension://${ID}/`));
    const beforeBuilds = await Promise.all(workersBeforeClick.map(runs));
    assert.ok(beforeBuilds.every(build => build === "B"), "only a previous worker or no worker before ↻");
    assert.ok(!relayBeforeClick.connected || relayBeforeClick.extension?.build === buildB.build);
    const clicksBeforeC = clicks;
    await pressReload(extensions);
    const workerC = await workerOf(target, buildC);
    const relayC = await connectedWith(buildC, relayBeforeClick.extension?.connectedAt, workerC);
    await checkCard(extensions);
    const optionsCAfter = await extensionPage(target, buildC, "options.html");
    const optionsCAfterView = await optionsSays(optionsCAfter.page, connectedOptions);
    await openTab(target, "/after-update");
    const newTabC = await until("a new tab's content script of build C", async () => await contentOf(workerC, `${siteUrl}/after-update`));
    const settingsC = await openSettings(target);
    const upToDateC = await settingsSay(settingsC, /^Connected$/u, "Up to date with this console.");
    await settingsC.close();
    const restartBeforeReload = {
      console: consoleC, loaded: optionsCBefore.loaded,
      before: {
        worker: beforeBuilds[0] ?? "none",
        relayRunsLatest: relayBeforeClick.connected && relayBeforeClick.extension?.build === buildC.build,
        optionsAsksReload: optionsCBeforeView.reload,
        panel: { guidance: panelCState.guidance, consoleFramed: panelCState.consoleFramed },
      },
      clicks: clicks - clicksBeforeC, loadedAfter: optionsCAfter.loaded, worker: await runs(workerC),
      relay: { build: labelOf(relayC.build), layout: relayC.layout ?? null, fresh: relayC.connectedAt !== relayBeforeClick.extension?.connectedAt },
      address: await address(workerC), options: { reload: optionsCAfterView.reload, status: optionsCAfterView.status },
      content: { newTab: newTabC }, settings: { state: upToDateC.state, upToDate: upToDateC.noted },
    };

    await close();
    await checkPublished();
    return {
      extensionId: ID,
      builds: variants.map(({ label }) => label),
      isolation: isolationResult,
      installed: optionsA.loaded,
      first: {
        worker: firstWorker, relay: { build: labelOf(relayA.build), layout: relayA.layout ?? null },
        address: addressA === "kept" ? "saved" : "lost", options: { reload: optionsAView.reload, status: optionsAView.status }, content: contentA, panel: panelAReady,
      },
      beforeReload: {
        console: consoleB, loaded: newerOptions.loaded, worker: workerBefore,
        relay: { build: labelOf(relayStale.build), fresh: relayStale.connectedAt !== relayA.connectedAt },
        settings: { state: reloadRequired.state, reloadRequired: reloadAsked },
        newerOptions: newerOptionsView.text,
        newerPanel: { guidance: newerPanelState.guidance, consoleFramed: newerPanelState.consoleFramed },
      },
      reload,
      transient,
      coldRestart,
      restartBeforeReload,
    };
  } finally {
    try {
      await close();
    } finally {
      try {
        await server?.stop();
      } finally {
        if (site.listening) await new Promise<void>((resolve) => site.close(() => resolve()));
        if (browser === undefined && root.startsWith(prefix)) await rm(root, { recursive: true });
      }
    }
  }
};
