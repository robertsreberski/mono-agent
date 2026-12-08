import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { startWebServer } from "../../dist/index.js";

// Browser smoke against the actual production bundle, HTTP routes, SQLite,
// and service worker. This harness owns its ephemeral listener and state.
const artifacts = fileURLToPath(new URL("../node_modules/.cache/console-appearance-settings/", import.meta.url));
await mkdir(artifacts, { recursive: true });
const root = await mkdtemp(join(artifacts, "state-"));
let server;
let browser;
try {
  server = await startWebServer({ host: "127.0.0.1", port: 0, stateDir: join(root, "console"),
    name: "Garden", env: {}, discoverImpl: async () => [], discoveryIntervalMs: 0, purgeIntervalMs: 0 });
  browser = await chromium.launch();
  const desktop = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, colorScheme: "light" });
  const dark = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: "dark" });
  const get = (path) => fetch(new URL(path, server.url));
  const save = async (value) => {
    const response = await fetch(new URL("api/v1/console/appearance", server.url), {
      method: "PUT", headers: { "content-type": "application/json", origin: new URL(server.url).origin },
      body: JSON.stringify(value),
    });
    assert.equal(response.status, 200);
  };
  const title = (page, name, theme) => page.waitForFunction(([expected, expectedTheme]) =>
    document.title === `${expected} · mono-agent` && document.documentElement.dataset.consoleTheme === expectedTheme, [name, theme]);
  const readyImage = (page, locator) => page.waitForFunction((selector) => {
    const image = document.querySelector(selector);
    return image?.complete && image.naturalWidth > 0;
  }, locator);

  await desktop.goto(server.url);
  await title(desktop, "Garden", "evergreen");
  // No agent is needed for either the dashboard entry or the mobile deep link.
  await desktop.getByRole("button", { name: "Console appearance", exact: true }).click();
  await mobile.goto(new URL("?settings=console", server.url).href);
  await title(mobile, "Garden", "evergreen");
  await desktop.getByRole("heading", { name: "Appearance", exact: true }).waitFor();
  const nameInput = desktop.locator("#console-name");
  const monogram = desktop.locator("#console-monogram");
  const saveButton = desktop.getByRole("button", { name: "Save appearance" });
  await nameInput.fill("Scratch");
  await desktop.getByRole("radio", { name: "Plum" }).check();
  await monogram.fill("$$");
  assert.equal(await saveButton.isDisabled(), true);
  assert.match(await desktop.getByAltText("Home-screen icon preview").getAttribute("src"), /theme=plum/u);
  assert.equal(await desktop.title(), "Garden · mono-agent");
  await desktop.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.equal(await nameInput.inputValue(), "Garden");
  assert.equal(await desktop.getByRole("radio", { name: "Evergreen" }).isChecked(), true);
  await nameInput.fill("Harbor");
  await desktop.getByRole("radio", { name: "Ocean" }).check();
  await monogram.fill("h7");
  await saveButton.click();
  await desktop.getByRole("status").filter({ hasText: "Appearance saved." }).waitFor();
  await title(desktop, "Harbor", "ocean");
  await title(mobile, "Harbor", "ocean");
  assert.equal(await mobile.locator("#console-monogram").inputValue(), "H7");
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await dark.goto(new URL("?settings=console", server.url).href);
  await title(dark, "Harbor", "ocean");
  for (const [page, file] of [[desktop, "desktop.png"], [mobile, "mobile.png"], [dark, "desktop-dark.png"]]) {
    await readyImage(page, ".appearance-preview img");
    await page.screenshot({ path: join(artifacts, file), animations: "disabled" });
  }
  await mobile.getByRole("button", { name: "Back from appearance" }).click();
  await mobile.getByRole("heading", { name: "Appearance", exact: true }).waitFor({ state: "hidden" });
  assert.equal(new URL(mobile.url()).searchParams.has("settings"), false);

  const sw = await (await get("sw.js")).text();
  for (const file of ["manifest.webmanifest", "icon.svg", "icon-192.png", "icon-512.png", "apple-touch-icon.png", "favicon.ico"]) {
    assert.equal(sw.includes(`url:"${file}"`), false, `${file} must not be precached`);
  }
  const icon = await browser.newPage({ viewport: { width: 600, height: 600 } });
  const seen = new Set();
  for (const [theme, name, mark] of [["ocean", "Harbor", "H7"], ["terracotta", "Kiln", "K2"]]) {
    for (const monogram of [undefined, mark]) {
      await save({ theme, name, monogram });
      const manifest = await (await get("manifest.webmanifest")).json();
      const url = manifest.icons.find((entry) => entry.sizes === "512x512").src;
      assert.equal(seen.has(url), false);
      seen.add(url);
      await icon.goto(new URL(url, server.url).href);
      await readyImage(icon, "img");
      await icon.locator("img").screenshot({ path: join(artifacts, `${theme}-${monogram ?? "plain"}.png`) });
    }
  }
  console.log(`PASS: dashboard and mobile appearance, draft/cancel/save, live cross-tab updates, uncached manifest/icon URLs; screenshots in ${artifacts}`);
} finally {
  await browser?.close();
  await server?.stop();
  await rm(root, { force: true, recursive: true });
}
