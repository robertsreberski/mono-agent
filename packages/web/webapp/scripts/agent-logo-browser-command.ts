/// <reference types="@vitest/browser/providers/playwright" />

import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserCommand } from "vitest/node";
import { logoPng } from "../../src/__tests__/agent-logo-fixture.js";

export const checkAgentLogos: BrowserCommand<[number, number, boolean]> = async (context, width, height, checkWorker) => {
  if (context.provider.name !== "playwright") throw new Error("Playwright required");
  const { startWebServer } = await import(/* @vite-ignore */ new URL("../../dist/server.js", import.meta.url).href);
  const cache = new URL("../node_modules/.cache/", import.meta.url);
  await mkdir(cache, { recursive: true });
  const root = await mkdtemp(new URL("agent-logo-", cache).pathname);
  const browser = await context.page.context().browser()!.newContext({
    viewport: { width, height }, deviceScaleFactor: 1, hasTouch: width < 600, isMobile: width < 600,
    serviceWorkers: checkWorker ? "allow" : "block", colorScheme: "light", reducedMotion: "reduce",
  });
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  let server: { port: number; stop(): Promise<void> } | undefined;
  try {
    const sources = ["alpha", "beta"].map((sourceId, index) => ({
      baseUrl: `http://127.0.0.1:${44001 + index}`,
      source: { schema: "agent-runtime.trace-source.v1", sourceId, label: index === 0 ? "Alpha Agent" : "Beta Agent",
        artifactDir: join(root, sourceId), pid: process.pid, status: "running", health: "running",
        startedAt: "2030-01-02T12:00:00Z", updatedAt: "2030-01-02T12:00:00Z", warnings: [] },
    }));
    const handle: NonNullable<typeof server> = await startWebServer({
      port: 0, host: "127.0.0.1", name: "Example Console", stateDir: join(root, "state"), voice: false,
      staticDir: new URL("../dist/", import.meta.url).pathname, discoveryIntervalMs: 0, purgeIntervalMs: 0,
      discoverImpl: async () => sources, fetchImpl: async (input: string) => {
        const url = new URL(input);
        if (url.pathname === "/v1/info") return Response.json({ schema: 1, label: url.port === "44001" ? "Alpha Agent" : "Beta Agent", model: "fixture/olive", capabilities: { attachments: true } });
        if (url.pathname === "/v1/turns") return new Response(new ReadableStream<Uint8Array>({ start(controller) { streams.push(controller); } }),
          { headers: { "content-type": "application/x-ndjson" } });
        return new Response(null, { status: 404 });
      },
    });
    server = handle;
    const base = `http://127.0.0.1:${handle.port}`;
    const post = (path: string, value: object) => fetch(`${base}${path}`, { method: "POST",
      body: JSON.stringify(value), headers: { "content-type": "application/json" } });
    const created = await post("/api/v1/threads", { sourceId: "alpha", title: "Sketch the ridge" });
    const { thread } = await created.json() as { thread: { id: string } };
    assert.equal((await post(`/api/v1/threads/${thread.id}/turns`, { text: "Sketch the fictional ridge." })).status, 202);
    const dashboard = await browser.newPage();
    dashboard.setDefaultTimeout(7500);
    const events = dashboard.waitForResponse((response) => response.url().startsWith(`${base}/api/v1/events`) && response.ok());
    await dashboard.goto(base);
    await events;
    const alpha = dashboard.getByRole("button", { name: /^Alpha Agent, online/u });
    const beta = dashboard.getByRole("button", { name: /^Beta Agent, online/u });
    const running = dashboard.locator(".running-card-agent");
    await alpha.getByText("AA").waitFor(); await beta.getByText("BA").waitFor();
    await running.getByText("AA").waitFor();
    const settings = await browser.newPage();
    settings.setDefaultTimeout(7500);
    await settings.goto(`${base}/?agent=alpha&settings=index`);
    await settings.getByRole("button", { name: "About this agent", exact: true }).click();
    const logo = settings.getByRole("region", { name: "Logo", exact: true });
    const pick = logo.getByLabel("Choose image…");
    const sample = (alternate: boolean) => ({ name: "ridge.png", mimeType: "image/png", buffer: logoPng(96, alternate) });
    const choose = (alternate: boolean) => pick.setInputFiles(sample(alternate));
    const picker = settings.getByRole("button", { name: "Settings agent: Alpha Agent, online" });
    await picker.getByText("AL", { exact: true }).waitFor();
    const save = logo.getByRole("button", { name: "Save logo" });
    const focused = (locator: import("playwright").Locator) => locator.evaluate(element => element === (element as { ownerDocument: { activeElement: unknown } }).ownerDocument.activeElement);
    const decodeImage = (image: import("playwright").Locator) => image.evaluate(node => (node as { decode(): Promise<void> }).decode());
    const mark = (page: typeof dashboard, selector: string, src: string) => page.locator(`${selector} img[src${src === "blob:" ? "^" : ""}="${src}"]`).waitFor();
    const heading = await logo.getByRole("heading", { name: "Logo" }).boundingBox();
    const build = await settings.getByText("Agent build", { exact: true }).boundingBox();
    const button = await save.boundingBox();
    assert.ok(heading && build && Math.abs(heading.x - build.x) <= 1, "Logo heading aligns with the facts above");
    assert.ok(button && button.height <= 32, "Save uses compact Settings geometry");
    assert.ok((await pick.boundingBox())!.width <= 1, "The native file control is visually hidden");
    const chooser = settings.waitForEvent("filechooser");
    await pick.press("Space");
    await (await chooser).setFiles(sample(false));
    await mark(settings, ".settings-logo-tile", "blob:");
    await logo.getByRole("status").getByText("ridge.png").waitFor();
    await pick.press("Tab");
    assert.equal(await focused(save), true, "Tab from the file input reaches Save");
    const shots = process.env.VITE_AGENT_LOGO_SHOTS;
    if (shots) {
      await mkdir(shots, { recursive: true });
      await logo.scrollIntoViewIfNeeded();
      await decodeImage(settings.locator(".settings-logo-tile img"));
      await settings.screenshot({ path: join(shots, `settings-logo-${width}x${height}.png`), animations: "disabled" });
    }
    assert.equal(await alpha.locator("img").count(), 0, "Preview is not a write");
    await save.press("Enter");
    await logo.getByText("Logo saved.").waitFor();
    assert.equal(await focused(pick), true, "Saving returns focus to the chooser");
    await alpha.locator("img").waitFor(); await running.locator("img").waitFor();
    const first = (await alpha.locator("img").getAttribute("src"))!;
    assert.match(first, /^\/api\/v1\/agents\/alpha\/logo\/[a-f0-9]{64}$/u);
    assert.equal(await alpha.locator("img").getAttribute("alt"), "");
    assert.equal(await running.locator("img").getAttribute("src"), first);
    await beta.getByText("BA").waitFor();
    const pickerImage = picker.locator("img");
    await pickerImage.waitFor();
    assert.equal(await pickerImage.getAttribute("src"), first);
    assert.equal(await pickerImage.getAttribute("alt"), "");
    await picker.press("Enter");
    const menu = settings.getByRole("menu");
    await menu.waitFor().catch(async (error: unknown) => { throw new Error(`Settings picker did not open: ${await picker.ariaSnapshot()}`, { cause: error }); });
    const alphaOption = menu.getByRole("menuitemradio", { name: "Alpha Agent, online" });
    const betaOption = menu.getByRole("menuitemradio", { name: "Beta Agent, online" });
    await betaOption.getByText("BE", { exact: true }).waitFor();
    await decodeImage(alphaOption.locator("img"));
    assert.equal(await alphaOption.locator("img").getAttribute("src"), first);
    if (shots && width === 1440) {
      await settings.screenshot({ path: join(shots, `settings-agent-picker-logo-${width}x${height}.png`), animations: "disabled" });
    }
    await settings.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
    // Existing keyboard selection and labels survive the image swap.
    await beta.press("Enter");
    await dashboard.waitForFunction('document.activeElement?.getAttribute("aria-label")?.startsWith("Beta Agent, online") && document.activeElement?.getAttribute("aria-pressed") === "true"');
    await alpha.press("Enter");
    if (shots) {
      await decodeImage(alpha.locator("img"));
      await dashboard.screenshot({ path: join(shots, `dashboard-logo-${width}x${height}.png`), animations: "disabled" });
    }
    await choose(true);
    await mark(settings, ".settings-logo-tile", "blob:");
    const replace = settings.waitForResponse((response) => response.url().endsWith("/agents/alpha/logo") && response.request().method() === "PUT");
    await save.click();
    const current = (await (await replace).json()).agent.logoUrl as string;
    assert.notEqual(current, first);
    await mark(dashboard, ".agent-chip-square[aria-label^='Alpha Agent']", current);
    await mark(dashboard, ".running-card-agent", current);
    assert.equal((await fetch(`${base}${first}`, { method: "HEAD" })).status, 404);
    // Simulate a broken image, then show that a new version resets the failure.
    const failAsset = (route: import("playwright").Route) => route.fulfill({ status: 404 });
    if (!checkWorker) await dashboard.route(`${base}${first}`, failAsset);
    await choose(false); await save.click();
    await logo.getByText("Logo saved.").waitFor();
    if (!checkWorker) {
      await alpha.getByText("AA").waitFor(); await running.getByText("AA").waitFor();
      await dashboard.unroute(`${base}${first}`, failAsset);
      await choose(true); await save.click();
      await mark(dashboard, ".agent-chip-square[aria-label^='Alpha Agent']", current);
      await mark(dashboard, ".running-card-agent", current);
    }
    let worker: import("playwright").Worker | undefined;
    if (checkWorker) {
      await settings.evaluate('navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready).then(() => true)');
      worker = browser.serviceWorkers().find((item) => item.url().endsWith("/sw.js"));
      assert.ok(worker, "Built Workbox worker must be registered");
    }
    await logo.getByRole("button", { name: "Remove logo" }).press("Enter");
    await logo.getByText("Logo removed.").waitFor();
    assert.equal(await focused(pick), true, "Removing returns focus before its button disappears");
    await picker.getByText("AL", { exact: true }).waitFor();
    await alpha.getByText("AA").waitFor(); await running.getByText("AA").waitFor();
    if (worker) {
      // Exercise the real compiled worker, with no console pages. Intercept
      // only the OS display API; this does not assert OS-specific rendering.
      await dashboard.close(); await settings.close();
      assert.equal(browser.pages().length, 0);
      const restored = await fetch(`${base}/api/v1/agents/alpha/logo`, { method: "PUT", headers: { origin: base, "content-type": "image/png" }, body: logoPng() });
      assert.equal(restored.status, 200);
      const received = await worker.evaluate(`(async () => {
        const displayed = [];
        self.registration.showNotification = async (_, options) => { displayed.push([options.icon, options.badge]); };
        for (const icon of [${JSON.stringify(`${base}${first}`)}, ${JSON.stringify(`${base}${current}`)}]) {
          const event = new PushEvent("push", { data: JSON.stringify({ web_push: 8030, notification: { title: "Synthetic update", icon } }) });
          let work;
          event.waitUntil = value => { work = value; };
          self.dispatchEvent(event);
          await work;
        }
        return { displayed, cached: Boolean(await caches.match(${JSON.stringify(`${base}${first}`)})) };
      })()`);
      assert.deepEqual(received, { displayed: [[`${base}${first}`, "/badge-96.png"], ["/icon-192.png", "/badge-96.png"]], cached: false });
    }
    return { width, height, worker: Boolean(worker) };
  } finally {
    for (const stream of streams) { try { stream.close(); } catch { /* already closed */ } }
    await browser.close(); await server?.stop(); await rm(root, { recursive: true, force: true });
  }
};
