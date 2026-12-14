import { strict as assert } from "node:assert";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { CHROME_EXTENSION_ID } from "../../src/browser-extension.js";
import { typeComposerLine } from "./composer-browser";

/** Playwright half of app's opt-in browser-send-smoke. Use the actual built
 * panel document in a tab (opening Chrome's native panel requires a gesture). */
export async function sendFromPanel(base: string, threadId: string, page: string, profile: string) {
  const extension = fileURLToPath(new URL("../../extension/dist/", import.meta.url));
  const browser = await chromium.launchPersistentContext(profile, {
    channel: "chromium", headless: true, viewport: null, reducedMotion: "reduce", executablePath: process.env.CHROME_EXTENSION_E2E_CHROMIUM,
    args: ["--window-size=1280,900", "--force-device-scale-factor=1", `--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  try {
    const panel = await browser.newPage();
    panel.setDefaultTimeout(15_000);
    const origin = `chrome-extension://${CHROME_EXTENSION_ID}`;
    await panel.goto(`${origin}/options.html`);
    await panel.locator("#console-url").fill(base);
    await panel.getByRole("button", { name: "Save" }).click();
    const status = async () => await (await fetch(`${base}/api/v1/browser/status`)).json() as {
      connected: boolean; groups: Array<{ threadId: string; tabCount: number; sharedTabCount: number; agentConnected: boolean }>;
    };
    await until(async () => (await status()).connected);
    await panel.setViewportSize({ width: 360, height: 800 });
    await panel.goto(`${origin}/sidepanel.html`);
    const frame = panel.frameLocator("#console");
    await frame.getByRole("button", { name: "Open New conversation" }).click();
    await frame.getByRole("combobox", { name: "Message" }).waitFor();
    const order = await browser.newPage();
    await order.goto(page);
    await order.bringToFront();
    // Keep the fictional order foregrounded while pressing the panel button.
    await panel.locator('#tab-action[aria-label^="Share "]').evaluate(button => (button as unknown as { click(): void }).click());
    const group = async () => (await status()).groups.find(item => item.threadId === threadId);
    await until(async () => (await group())?.sharedTabCount === 1);
    const before = await group();
    assert.equal(before?.tabCount, 1);
    assert.equal(before.agentConnected, false);
    const stopSharing = panel.locator('#tab-action[data-kind="unshare"]');
    await stopSharing.waitFor();
    await panel.bringToFront();
    await stopSharing.waitFor({ state: "hidden" });
    const send = async (prompt: string, shared: boolean) => {
      await typeComposerLine(frame.getByRole("combobox", { name: "Message" }), prompt);
      const [submitted] = await Promise.all([
        panel.waitForResponse(item => item.url() === `${base}/api/v1/threads/${threadId}/composer-submissions`),
        frame.getByRole("button", { name: "Send message" }).click(),
      ]);
      assert.equal(submitted.status(), 202);
      assert.equal(submitted.request().postDataJSON().browserMode, "off");
      assert.equal(submitted.request().postDataJSON().agentEntry.browser, shared ? "auto-with-chrome" : "off");
      assert.equal(Boolean(submitted.request().headers()["x-mono-browser-instance"]), true);
    };
    await send("Check my shared order page.", true);
    await frame.getByText("Checked the example page.", { exact: true }).first().waitFor({ timeout: 45_000 });
    assert.equal(order.url(), page);
    await frame.getByRole("button", { name: "Add files and tools" }).click();
    await frame.getByRole("menuitem", { name: "Agent access" }).click();
    await frame.getByRole("menuitemcheckbox", { name: "Browser" }).click();
    await panel.keyboard.press("Escape");
    await send("Just reply here.", false);
    await frame.getByText("Ordinary chat confirmed.", { exact: true }).first().waitFor();
    assert.equal((await group())?.agentConnected, false);
  } finally { await browser.close(); }
}

async function until(done: () => Promise<boolean>) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (await done()) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error("Timed out waiting for shared Chrome");
}
