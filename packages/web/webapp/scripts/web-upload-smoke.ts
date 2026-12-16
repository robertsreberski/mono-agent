import { strict as assert } from "node:assert";
import { join } from "node:path";
import { chromium } from "playwright";

/** Opt-in Playwright driver for the built web server, with disk-backed files. */
export async function uploadFromPicker(base: string, thread: string, files: string[], evidence: string) {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1360, height: 900 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(30_000);
    await page.goto(`${base}/?thread=${thread}`);
    const upload = async (paths: string[], expected: string) => {
      await page.getByRole("button", { name: "Add files and tools" }).click();
      const picker = page.waitForEvent("filechooser");
      await page.getByRole("menuitem", { name: "Upload files" }).click();
      const chooser = await picker;
      assert.ok([null, "", "*"].includes(await chooser.element().getAttribute("accept")));
      await chooser.setFiles(paths);
      await page.locator('.composer-attachments .attachment-chip[aria-label="document attachment"]').nth(paths.length - 1).waitFor();
      const result = page.waitForResponse(item => item.url().endsWith(`/threads/${thread}/composer-submissions`));
      await page.getByRole("button", { name: "Send message" }).click();
      assert.ok((await result).ok());
      try { await page.getByText(expected, { exact: true }).first().waitFor(); }
      catch { throw new Error(`Missing upload reply: ${(await page.locator("body").innerText()).slice(-500)}`); }
    };
    await upload(files.slice(0, 1), "Archive received.");
    await page.screenshot({ path: join(evidence, "desktop.png") });
    await page.setViewportSize({ width: 390, height: 844 });
    await upload(files.slice(1), "Both files received.");
    await page.screenshot({ path: join(evidence, "mobile.png") });
    return await page.locator('a[download="archive"]').first().getAttribute("href");
  } finally { await browser.close(); }
}
