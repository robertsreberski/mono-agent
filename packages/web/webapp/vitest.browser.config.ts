/// <reference types="vitest/config" />
/// <reference types="@vitest/browser/providers/playwright" />

import { cp, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { checkAgentLogos } from "./scripts/agent-logo-browser-command";
import { checkChromeExtension } from "./scripts/chrome-extension-browser-command";
import { checkDiagramRenderer } from "./scripts/diagram-browser-command";
import { checkPdfServer } from "./scripts/pdf-browser-command";
import { checkPdfExportVisuals } from "./scripts/pdf-export-browser-command";
import { checkAudioServer, replyAudioRequests, routeReplyAudio, tapReplyAudio } from "./scripts/reply-audio-browser-command";
import { checkVisualServer, clickInReplyVisual, evaluateInReplyVisual, focusInsideReplyVisual, replyVisualTrees, inspectReplyVisuals, pressEscapeInReplyVisual, pressInReplyVisual, pressKey, prepareVisualKitScreenshots, reachEndOfReplyVisuals, recordVisualErrors, recordVisualSound, replyVisualRequests, routeReplyVisuals, tapInReplyVisual, visualSound, visualsGuideSource } from "./scripts/reply-visual-browser-command";
import { checkExtensionEmbed } from "./scripts/extension-embed-browser-command";
import { checkStableExtensionReload } from "./scripts/stable-extension-browser-command";
import react from "@vitejs/plugin-react";
import { pdfAssets } from "./pdf-assets";
import { sharedSourceAliases } from "./shared-sources";
import type { BrowserCommand } from "vitest/node";
import { searchForWorkspaceRoot } from "vite";
import { defineConfig } from "vitest/config";

type EmulatedColorScheme = "light" | "dark" | null;

// Screenshot artifacts and pixel assertions need an unscaled test iframe.
const prepareCapabilityScreenshots: BrowserCommand<[unscaled?: boolean]> = async (context, unscaled) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  if (unscaled || process.env.VITE_CAPABILITY_SHOTS || process.env.VITE_AGENT_SETTINGS_SHOTS || process.env.VITE_SETTINGS_DESIGN_SHOTS) await context.page.setViewportSize({ width: 1440, height: 2000 });
};

// The Settings geometry fixture uses the unlettered Evergreen icon, without a console server.
const mockEvergreenPreview: BrowserCommand<[]> = async (context) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  await context.page.route("**/console-icon-preview.png?theme=evergreen&monogram=", route =>
    route.fulfill({ path: join(process.cwd(), "public/icon-192.png") }), { times: 1 });
};

// Host update screenshots: a runner tall enough for whole-page captures at 1 CSS px per pixel.
const prepareHostUpdateScreenshots: BrowserCommand<[]> = async (context) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  if (process.env.VITE_HOST_UPDATE_SHOTS || process.env.VITE_HOST_APPLY_SHOTS) await context.page.setViewportSize({ width: 1440, height: 2000 });
};

// Evidence frames carry no stray hover: park the real pointer outside the test frame.
const parkPointer: BrowserCommand<[]> = async (context) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  await context.page.mouse.move(0, 0);
};

const tapSettingsInputBand: BrowserCommand<[]> = async (context) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  const input = context.iframe.getByRole("textbox", { name: "Name", exact: true });
  await input.evaluate((element) => (element as { scrollIntoView: (options: { block: string; inline: string }) => void }).scrollIntoView({ block: "center", inline: "center" }));
  const box = await input.boundingBox();
  if (!box) throw new Error("Settings input missing");
  // A Settings field is its own 44px touch target. Tap just inside its top
  // edge; Vitest may scale the iframe, so the offset is proportional.
  await context.page.touchscreen.tap(box.x + box.width / 2, box.y + box.height * (3 / 44));
};

const prepareUsageAnalyticsScreenshots: BrowserCommand<[]> = async (context) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  if (process.env.VITE_USAGE_ANALYTICS_SHOTS || process.env.VITE_USAGE_QUOTA_LINES_SHOTS) await context.page.setViewportSize({ width: 1440, height: 2000 });
};

const dragVoiceNote: BrowserCommand<[]> = async (context) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  const bounds = await context.iframe.getByRole("slider", { name: "Seek voice note" }).boundingBox();
  if (!bounds) throw new Error("Voice waveform missing");
  await context.page.mouse.move(bounds.x + bounds.width / 4, bounds.y + bounds.height / 2);
  await context.page.mouse.down();
  await context.page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2, { steps: 5 });
  await context.page.mouse.up();
};

// Playwright keyboard typing bypasses the composition lifecycle. Drive a real
// Chromium composition in the test iframe, leaving WebKit to device testing.
const composeMessage: BrowserCommand<[text: string, commit: boolean]> = async (context, text, commit) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  const session = await context.page.context().newCDPSession(context.page);
  try {
    if (commit) await session.send("Input.insertText", { text });
    else await session.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
  } finally { await session.detach(); }
};

// A real touch pan hands the pointer off to Chromium (pointercancel, not
// pointerup). A synthetic click cannot reproduce that distinction.
const scrollTranscript: BrowserCommand<[]> = async context => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  const bounds = await context.iframe.locator(".thread-viewport").boundingBox();
  if (!bounds) throw new Error("Missing transcript");
  const session = await context.page.context().newCDPSession(context.page);
  try {
    for (const offset of [60, 100, 160, 220]) {
      await session.send("Input.dispatchTouchEvent", { type: offset === 60 ? "touchStart" : "touchMove",
        touchPoints: [{ x: bounds.x + bounds.width / 2, y: bounds.y + offset }] });
    }
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally { await session.detach(); }
};

const tapOutsideComposer: BrowserCommand<[]> = async (context) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  await context.iframe.getByTestId("composer-surround").tap({ position: { x: 8, y: 8 } });
};

const tapComposerTool: BrowserCommand<["trigger" | "commands"]> = async (context, target) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  const control = target === "trigger"
    ? context.iframe.getByRole("button", { name: "Add files and tools", exact: true })
    : context.iframe.getByRole("menuitem", { name: "Commands", exact: true });
  await control.tap();
};

const tapSuggestion: BrowserCommand<[]> = async (context) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  await context.iframe.getByRole("option", { selected: true }).tap();
};

const tapReplyOption: BrowserCommand<[string]> = async (context, label) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  await context.iframe.getByRole("button", { name: label, exact: true }).tap();
};

const tapAboutAgentRow: BrowserCommand<[]> = async (context) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  // The target may be covered by the modal menu backdrop. Send the actual
  // touch to the row's coordinates rather than waiting for the row to receive it.
  await context.iframe.locator('[data-settings-leaf="agent-about"]').tap({ force: true });
};

const emulateReducedMotion: BrowserCommand<["reduce" | "no-preference" | null]> = async (context, reducedMotion) => {
  if (context.provider.name !== "playwright") throw new Error("emulateReducedMotion requires Playwright");
  await context.page.emulateMedia({ reducedMotion });
};

/** Windows High Contrast and its relatives: the system palette replaces authored colours. */
const emulateForcedColors: BrowserCommand<["active" | "none" | null]> = async (context, forcedColors) => {
  if (context.provider.name !== "playwright") throw new Error("emulateForcedColors requires Playwright");
  await context.page.emulateMedia({ forcedColors });
};

const emulateColorScheme: BrowserCommand<[EmulatedColorScheme]> = async (context, colorScheme) => {
  if (context.provider.name !== "playwright") {
    throw new Error(`emulateColorScheme requires Playwright, received ${context.provider.name}`);
  }
  if (colorScheme !== null && colorScheme !== "light" && colorScheme !== "dark") {
    throw new Error(`Unsupported color scheme: ${String(colorScheme)}`);
  }
  await context.page.emulateMedia({ colorScheme });
};

/**
 * Screenshot evidence is opt-in per suite through `VITE_<SUITE>_SHOTS=<absolute
 * dir>`. Add those directories to Vite's file-serving allowlist for artifact
 * retrieval. This controls reads, not screenshot write authority; individual
 * suites decide whether/where to capture evidence.
 */
const screenshotDirectories = Object.entries(process.env)
  .filter(([name, value]) => /^VITE_[A-Z0-9_]+_SHOTS$/u.test(name) && value !== undefined && value.length > 0)
  .map(([, value]) => value as string);

// Opt-in artifact from the real synthetic Chromium microphone, for built-dist smoke.
const saveVoiceFixture: BrowserCommand<[number[]]> = async (_context, bytes) => {
  const directory = process.env.VITE_VOICE_SHOTS;
  if (!directory) return;
  if (bytes.length === 0 || bytes.length > 10 * 1024 * 1024) throw new Error("Invalid synthetic voice fixture size");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "chromium-synthetic-recording.webm"), Buffer.from(bytes));
};

// Real production shell + security middleware, in an isolated automated server.
// Only API data/audio are synthetic; no media method or CSP is mocked.
const checkServerVoicePlayback: BrowserCommand<[object, object, number[]]> = async (context, bootstrap, detail, bytes) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  // Browser tests run after the package build. Load its actual server rather
  // than importing server sources into the webapp TypeScript project.
  const serverUrl = new URL("../dist/server.js", import.meta.url).href;
  const { startWebServer } = await import(/* @vite-ignore */ serverUrl);
  const cache = new URL("./node_modules/.cache/", import.meta.url);
  await mkdir(cache, { recursive: true });
  const root = await mkdtemp(new URL("voice-playback-", cache).pathname);
  let server: { port: number; stop(): Promise<void> } | undefined;
  const browser = await context.page.context().browser()!.newContext({
    serviceWorkers: "block", viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true,
  });
  try {
    const handle: NonNullable<typeof server> = await startWebServer({
      port: 0, host: "127.0.0.1", stateDir: join(root, "state"),
      staticDir: new URL("./dist/", import.meta.url).pathname,
      discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [],
    });
    server = handle;
    const tab = await browser.newPage();
    tab.setDefaultTimeout(5000);
    const violations: string[] = [];
    await tab.exposeFunction("recordMediaViolation", (directive: string) => violations.push(directive));
    await tab.addInitScript(`
      localStorage.setItem("mono-agent.web.selected-agent", "alpha");
      document.addEventListener("securitypolicyviolation", event => {
        if (event.effectiveDirective === "media-src") {
          void window.recordMediaViolation(event.effectiveDirective);
        }
      });
    `);
    await tab.route("**/api/v1/**", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith("/content")) {
        await route.fulfill({ body: Buffer.from(bytes), contentType: "application/octet-stream", headers: { "X-Content-Type-Options": "nosniff", "Content-Disposition": "attachment" } });
        return;
      }
      const body = path === "/api/v1/bootstrap" ? bootstrap
        : path === "/api/v1/threads/voice-created" ? detail
        : path === "/api/v1/threads" ? { threads: [(detail as { thread: object }).thread] }
        : path === "/api/v1/threads/active" ? { threads: [], total: 0, truncated: false, runningCounts: {} }
        : path.endsWith("/skills") ? { status: "unsupported", items: [] }
        : path === "/api/v1/host/update" ? { update: { state: "unsupported", reason: "not_managed" }, checking: false }
        : path.endsWith("/projects") || path.endsWith("/tags") ? []
        : path.endsWith("/events") ? null : {};
      await route.fulfill(body === null
        ? { contentType: "text/event-stream", body: ": synthetic idle\n\n" }
        : { json: body });
    });
    const response = await tab.goto(`http://127.0.0.1:${handle.port}/`);
    const csp = response?.headers()["content-security-policy"];
    if (!csp?.split("; ").includes("media-src 'self' blob:")) throw new Error(`Unexpected shell CSP: ${csp}`);
    // Selecting through the real UI also exercises the production message path.
    await tab.getByRole("button", { name: "Open Synthetic voice conversation", exact: true }).click();
    const play = tab.getByRole("button", { name: /^Play voice note/ });
    for (const control of [play]) {
      const bounds = await control.boundingBox();
      if (!bounds || bounds.width < 44 || bounds.height < 44) throw new Error("Touch target smaller than 44px");
    }
    await play.click();
    const audio = tab.locator(".message-attachments audio");
    await audio.evaluate(async node => {
      const media = node as unknown as { paused: boolean; currentTime: number; src: string; error: { code: number } | null };
      const deadline = Date.now() + 5000;
      while (media.paused || media.currentTime <= 0) {
        if (media.error) throw new Error(`Native audio error ${media.error.code}`);
        if (Date.now() > deadline) throw new Error("Blob audio did not advance");
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      if (!media.src.startsWith("blob:")) throw new Error("Expected blob playback");
    });
    if (await tab.getByText("Audio preview unavailable. Try again.", { exact: true }).count()) throw new Error("Voice note entered its error path");
    if (violations.length) throw new Error(`CSP violations: ${violations.join(", ")}`);
    return { csp, played: true, mediaViolations: violations };
  } finally { await browser.close(); await server?.stop(); await rm(root, { recursive: true, force: true }); }
};

/**
 * The update hand-over a hard reload used to be needed for, end to end: the
 * real built shell, its real generated service worker and the real console
 * server, replaced on the same port by one serving a different build -- what
 * `mono-agent update` or `mono-agent web restart` does to an open console.
 *
 * The "builds" are the one `dist/` with a marker in `index.html` and the
 * worker's precache revision for it changed to match, which is how a rebuilt
 * shell looks to the browser.
 *
 * The console is replaced TWICE without navigating. Chromium schedules its own
 * check of the worker script after a navigation and defers it while requests
 * are in flight -- the console's event stream always is -- so it fires when
 * the first restart breaks that stream and may find the first new build
 * itself. Nothing schedules another, so only the page can find the second.
 */
const checkServiceWorkerHandoff: BrowserCommand<[]> = async (context) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  const serverUrl = new URL("../dist/server.js", import.meta.url).href;
  const { startWebServer } = await import(/* @vite-ignore */ serverUrl);
  const cache = new URL("./node_modules/.cache/", import.meta.url);
  await mkdir(cache, { recursive: true });
  const root = await mkdtemp(new URL("sw-handoff-", cache).pathname);
  const dist = new URL("./dist/", import.meta.url).pathname;
  // Express validates these files against a size-and-mtime ETag, so copies
  // written in one millisecond with same-length markers would revalidate as
  // unchanged: each build gets its own time.
  const buildDir = async (marker: string, builtAt: string): Promise<string> => {
    const directory = join(root, `dist-${marker}`);
    await cp(dist, directory, { recursive: true });
    const shell = await readFile(join(directory, "index.html"), "utf8");
    if (!shell.includes("</head>")) throw new Error("Built shell has no </head>");
    await writeFile(join(directory, "index.html"), shell.replace("</head>", `<meta name="mono-agent-test-build" content="${marker}"></head>`));
    const worker = await readFile(join(directory, "sw.js"), "utf8");
    const revised = worker.replace(/(\{url:"index\.html",revision:")[0-9a-f]+(")/u, `$1test-${marker}$2`);
    if (revised === worker) throw new Error("Generated worker has no index.html precache entry");
    await writeFile(join(directory, "sw.js"), revised);
    for (const file of ["index.html", "sw.js"]) await utimes(join(directory, file), new Date(builtAt), new Date(builtAt));
    return directory;
  };
  type Handle = { port: number; stop(): Promise<void> };
  const start = async (staticDir: string, version: string, port: number): Promise<Handle> => await startWebServer({
    port, host: "127.0.0.1", stateDir: join(root, "state"), staticDir, build: { version },
    discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [],
  });
  let server: Handle | undefined;
  const browser = await context.page.context().browser()!.newContext({ serviceWorkers: "allow", viewport: { width: 1280, height: 800 } });
  try {
    const [old, next, latest] = await Promise.all([
      buildDir("old", "2030-01-01T00:00:00.000Z"), buildDir("next", "2030-01-02T00:00:00.000Z"), buildDir("latest", "2030-01-03T00:00:00.000Z"),
    ]);
    server = await start(old, "0.0.0-old", 0);
    const port = server.port;
    const replaceConsole = async (staticDir: string, version: string): Promise<void> => {
      await server?.stop();
      server = undefined;
      server = await start(staticDir, version, port);
    };
    const tab = await browser.newPage();
    tab.setDefaultTimeout(30_000);
    const marker = async (): Promise<string | null> =>
      await tab.locator('meta[name="mono-agent-test-build"]').getAttribute("content");
    // Page-side code is passed as source: this config is type-checked without
    // the DOM. (Not to `waitForFunction`, which the shell's CSP refuses to eval.)
    const registrationState = async (): Promise<string> => JSON.stringify(await tab.evaluate(`navigator.serviceWorker.getRegistration()
      .then((current) => ({ active: current?.active?.state, waiting: current?.waiting?.state, installing: current?.installing?.state }))`));
    const controlled = async (): Promise<boolean> => await tab.evaluate("navigator.serviceWorker.controller !== null") === true;

    await tab.goto(`http://127.0.0.1:${port}/`);
    await tab.evaluate("navigator.serviceWorker.ready.then(() => undefined)");
    // The first visit installs the worker; the second is the one it answers,
    // as every later visit to an installed console is.
    await tab.reload();
    const answeredByWorker = await controlled();
    const loaded = await marker();

    await replaceConsole(next, "0.0.0-next");
    const notice = tab.getByRole("button", { name: "Reload now" });
    await notice.waitFor();

    // Count installs from here on, then replace the console again.
    await tab.evaluate(`navigator.serviceWorker.getRegistration().then((current) => {
      window.installs = 0;
      current?.addEventListener("updatefound", () => {
        const worker = current.installing;
        worker?.addEventListener("statechange", () => { if (worker.state === "installed") window.installs += 1; });
      });
    })`);
    await replaceConsole(latest, "0.0.0-latest");
    // No navigation since the first replacement: the page itself has to look.
    // At worst one routine window and its trailing check.
    await tab.waitForFunction(() => ((globalThis as { installs?: number }).installs ?? 0) > 0, undefined, { timeout: 45_000 })
      .catch(async (error: unknown) => {
        throw new Error(`The page never looked for the replaced console's worker (${await registrationState()}): ${String(error)}`);
      });
    const foundWithoutNavigation = true;

    // The root cause: an ordinary reload is still answered by the OLD worker
    // from its precache, while the new one waits behind the open page --
    // which is why only a hard reload, bypassing the worker, reached it.
    await tab.reload();
    const afterPlainReload = await marker();
    await notice.waitFor();

    await Promise.all([tab.waitForEvent("load"), notice.click()]);
    await tab.locator('meta[name="mono-agent-test-build"][content="latest"]').waitFor({ state: "attached" });
    const afterHandoff = await marker();
    const stillControlled = await controlled();
    return { controlled: answeredByWorker, loaded, foundWithoutNavigation, afterPlainReload, afterHandoff, stillControlled };
  } finally {
    await browser.close();
    await server?.stop();
    await rm(root, { recursive: true, force: true });
  }
};

export default defineConfig({
  // Optimizing react-dom/client after tests start reloads the runner and can
  // leave React's hooks and renderer on different dependency generations.
  optimizeDeps: { include: ["@base-ui/react/alert-dialog", "react-dom/client"] },
  resolve: { alias: sharedSourceAliases },
  plugins: [react(), pdfAssets()],
  ...(screenshotDirectories.length === 0 ? {} : { server: { fs: { allow: [searchForWorkspaceRoot(process.cwd()), ...screenshotDirectories] } } }),
  test: {
    include: ["src/**/*.browser.test.tsx"],
    setupFiles: ["./src/test/setup.ts"],
    css: true,
    browser: {
      enabled: true,
      headless: true,
      provider: "playwright",
      screenshotFailures: false,
      instances: [
        {
          browser: "chromium",
          name: "chromium",
          launch: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] },
          provide: { providerUsageTouch: false },
          context: { viewport: { width: 1440, height: 1000 }, hasTouch: false },
        },
        // Tablet layout must exercise real coarse-pointer / no-hover CSS,
        // not just a desktop browser resized to an iPad viewport.
        {
          browser: "chromium",
          name: "chromium-tablet",
          include: ["src/Dashboard.browser.test.tsx", "src/Branch.browser.test.tsx"],
          exclude: ["src/**/!(Dashboard|Branch).browser.test.tsx"],
          // Keep the runner larger than every tested viewport so screenshots
          // are captured at 1 CSS px per pixel, without iframe downscaling.
          context: { viewport: { width: 1440, height: 1200 }, hasTouch: true },
        },
        // Local iOS-engine coverage without requiring WebKit in the existing
        // Chromium-only CI/standalone installation: WEBAPP_TEST_WEBKIT=1.
        ...(process.env.WEBAPP_TEST_WEBKIT === "1" ? [{
          browser: "webkit" as const,
          name: "webkit-chat",
          include: ["src/components/ComposerCommands.browser.test.tsx", "src/components/Composer.browser.test.tsx", "src/components/ComposerDraft.browser.test.tsx", "src/components/ComposerComputer.browser.test.tsx", "src/components/Chat.browser.test.tsx", "src/VoiceConversation.browser.test.tsx", "src/components/QuickReplies.browser.test.tsx", "src/components/ReplyDiagram.browser.test.tsx", "src/components/ReplyVisual.browser.test.tsx", "src/components/ReplyPdf.browser.test.tsx", "src/components/ReplyAudio.browser.test.tsx"],
          exclude: ["src/**/!(ComposerCommands|Composer|ComposerDraft|ComposerComputer|Chat|VoiceConversation|QuickReplies|ReplyDiagram|ReplyVisual|ReplyPdf|ReplyAudio).browser.test.tsx"],
          context: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
        }] : []),
        // Pictures of the audio player, opt-in: two device pixels to one, for a thumb and for a mouse.
        ...(process.env.VITE_AUDIO_SHOTS ? [true, false].map((hasTouch) => ({
          browser: "chromium" as const, name: hasTouch ? "chromium-audio-phone" : "chromium-audio-desktop",
          include: ["src/components/ReplyAudio.browser.test.tsx"], exclude: ["src/**/!(ReplyAudio).browser.test.tsx"],
          context: { viewport: { width: 1440, height: 2000 }, deviceScaleFactor: 2, hasTouch },
        })) : []),
        ...(process.env.WEBAPP_AGENT_SETTINGS_TOUCH_CAPTURE === "1" ? [{
          browser: "chromium" as const, name: "chromium-settings-capture",
          include: ["src/Capabilities.browser.test.tsx"], exclude: ["src/**/!(Capabilities).browser.test.tsx"],
          context: { viewport: { width: 1440, height: 1000 }, hasTouch: true },
        }] : []),
        // Exercise PM's native Android block-mutation path as well as touch.
        {
          browser: "chromium",
          name: "chromium-composer-touch",
          include: ["src/components/ComposerCommands.browser.test.tsx"],
          // Opt-in mobile shell captures need genuine coarse pointer CSS too.
          exclude: [process.env.VITE_REFERENCE_SHOTS
            ? "src/**/!(ComposerCommands|ConversationSwitch).browser.test.tsx"
            : "src/**/!(ComposerCommands).browser.test.tsx"],
          context: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true,
            userAgent: "Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/153.0.0.0 Mobile Safari/537.36" },
        },
        // A touchscreen laptop: the primary pointer is a mouse (fine, hover) and a
        // coarse pointer is also present. Playwright's `hasTouch` makes the primary
        // pointer coarse, so the pointer types are set in Blink directly
        // (PointerType: coarse = 2, fine = 4; HoverType: hover = 2).
        {
          browser: "chromium",
          name: "chromium-hybrid",
          include: ["src/SettingsDesignSystem.browser.test.tsx"],
          exclude: ["src/**/!(SettingsDesignSystem).browser.test.tsx"],
          launch: { args: ["--blink-settings=primaryPointerType=4,availablePointerTypes=6,primaryHoverType=2,availableHoverTypes=2"] },
          // The suite fails, rather than quietly running as a mouse-only desktop, if Chromium stops honouring the flag.
          provide: { settingsHybridPointer: true },
          context: { viewport: { width: 1440, height: 1000 }, hasTouch: false },
        },
        // Instance include patterns merge with the suite's include; explicitly
        // exclude other files so only the touch regressions get a second context.
        {
          browser: "chromium",
          name: "chromium-touch",
          include: ["src/components/ProviderUsage.browser.test.tsx", "src/components/agent-settings/ProvidersSection.browser.test.tsx", "src/components/QuickReplies.browser.test.tsx", "src/AgentSettingsGeometry.browser.test.tsx", "src/components/agent-settings/ExpandedSettings.browser.test.tsx", "src/components/agent-settings/SubagentsSettings.browser.test.tsx", "src/components/Compaction.browser.test.tsx", "src/SettingsDesignSystem.browser.test.tsx", "src/components/ReplyAudio.browser.test.tsx"],
          exclude: ["src/**/!(ProviderUsage|ProvidersSection|QuickReplies|AgentSettingsGeometry|ExpandedSettings|SubagentsSettings|Compaction|SettingsDesignSystem|ReplyAudio).browser.test.tsx"],
          provide: { providerUsageTouch: true },
          context: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
        },
      ],
      commands: { checkDiagramRenderer, checkPdfServer, checkPdfExportVisuals, checkAudioServer, routeReplyAudio, replyAudioRequests, tapReplyAudio, checkVisualServer, clickInReplyVisual, evaluateInReplyVisual, pressInReplyVisual, pressKey, prepareVisualKitScreenshots, recordVisualErrors, recordVisualSound, visualsGuideSource, tapInReplyVisual, visualSound, replyVisualTrees, pressEscapeInReplyVisual, reachEndOfReplyVisuals, routeReplyVisuals, replyVisualRequests, inspectReplyVisuals, focusInsideReplyVisual, emulateForcedColors, scrollTranscript, tapOutsideComposer, tapComposerTool, tapSuggestion, composeMessage, checkAgentLogos, checkChromeExtension, checkExtensionEmbed, checkStableExtensionReload, checkServiceWorkerHandoff, mockEvergreenPreview, prepareCapabilityScreenshots, prepareHostUpdateScreenshots, parkPointer, tapSettingsInputBand, prepareUsageAnalyticsScreenshots, checkServerVoicePlayback, dragVoiceNote, emulateColorScheme, emulateReducedMotion, saveVoiceFixture, tapReplyOption, tapAboutAgentRow },
    },
  },
});
