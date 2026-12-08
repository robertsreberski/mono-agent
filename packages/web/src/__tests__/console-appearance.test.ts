import { readFile, rm } from "node:fs/promises";
import { hostname } from "node:os";
import { get as httpGet } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONSOLE_APPEARANCE_KEY, inspectWebConsoleAppearance, parseManagedWebAppearanceStartup } from "../console-appearance.js";
import { CONSOLE_GLYPHS, loadConsoleIconGlyphs } from "../console-icon-glyphs.js";
import { ICON_TYPES } from "../console-icons.js";
import { startWebServer, type StartWebServerOptions, type WebServerHandle } from "../server.js";
import { resetWebState } from "../state-paths.js";
import { temporaryRoot } from "./helpers.js";


const roots: string[] = [];
const handles: WebServerHandle[] = [];
const staticDir = fileURLToPath(new URL("../../webapp/public", import.meta.url));

afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.stop()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function start(options: StartWebServerOptions = {}) {
  const root = await temporaryRoot("web-appearance-");
  roots.push(root);
  const handle = await startWebServer({
    host: "127.0.0.1", port: 0, staticDir, stateDir: join(root, "state"),
    discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [], ...options,
  });
  handles.push(handle);
  return handle;
}

const appearanceUrl = (handle: WebServerHandle) => new URL("api/v1/console/appearance", handle.url);
const getAppearance = async (handle: WebServerHandle) => (await fetch(appearanceUrl(handle))).json();
const save = (handle: WebServerHandle, body: unknown, origin: string | null = new URL(handle.url).origin) =>
  fetch(appearanceUrl(handle), {
    method: "PUT", body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...(origin === null ? {} : { origin }) },
  });

describe("console appearance", () => {
  it("ships a nonempty anti-aliased mask for every accepted monogram glyph", async () => {
    const atlas = await loadConsoleIconGlyphs();
    expect([...atlas.keys()].join("")).toBe(CONSOLE_GLYPHS);
    for (const { top, end, alpha } of atlas.values()) {
      expect(end).toBeGreaterThan(top);
      expect(alpha.includes(255)).toBe(true);
      expect(alpha.some((value) => value > 0 && value < 255)).toBe(true);
    }
  });

  it("seeds legacy managed options once, preserves UI choices, and consumes each explicit request once", async () => {
    const legacy = { name: "Garden", theme: "plum", appearanceStartupMode: "seed" } as const;
    let handle = await start(legacy);
    const { stateDir } = handle;
    expect(await getAppearance(handle)).toMatchObject({ appearance: { theme: "plum", name: "Garden" } });
    const updated = await save(handle, { name: "  Studio  ", theme: "ocean", monogram: "s4" });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({ displayName: "Studio", appearance: { name: "Studio", theme: "ocean", monogram: "S4" } });
    expect(await inspectWebConsoleAppearance({ stateDir })).toEqual({ appearance: { name: "Studio", theme: "ocean", monogram: "S4" }, requestId: null });
    await handle.stop();

    handle = await start({ ...legacy, stateDir });
    expect(await getAppearance(handle)).toMatchObject({ displayName: "Studio", theme: "ocean" });
    await handle.stop();
    const requestId = randomUUID();
    const explicit = { requestId, previousRequestId: null, replaceTheme: true, replaceName: false };
    handle = await start({ ...legacy, stateDir, appearanceStartupMode: explicit });
    expect(await getAppearance(handle)).toMatchObject({ appearance: { name: "Studio", theme: "plum", monogram: "S4" } });
    expect((await save(handle, { theme: "ocean", monogram: "G" })).status).toBe(200);
    await handle.stop();

    handle = await start({ ...legacy, stateDir, appearanceStartupMode: explicit });
    expect(await getAppearance(handle)).toMatchObject({ displayName: hostname(), appearance: { theme: "ocean", monogram: "G" } });
    await handle.stop();
    handle = await start({ ...legacy, stateDir, name: null,
      appearanceStartupMode: { requestId: randomUUID(), previousRequestId: requestId, replaceTheme: false, replaceName: true } });
    expect(await getAppearance(handle)).toMatchObject({ displayName: hostname(), theme: "ocean" });
    await handle.stop();
    handle = await start({ ...legacy, stateDir, appearanceStartupMode: explicit });
    expect(await getAppearance(handle)).toMatchObject({ displayName: hostname(), theme: "ocean" });
    await handle.stop();

    // Foreground flags are direct overrides and omission preserves the UI.
    handle = await start({ stateDir, name: "Shed" });
    expect(await getAppearance(handle)).toMatchObject({ displayName: "Shed", theme: "ocean" });
    await handle.stop();
    handle = await start({ stateDir, name: null });
    expect(await getAppearance(handle)).toMatchObject({ displayName: hostname(), theme: "ocean" });
    await handle.stop();
    await resetWebState({ stateDir });
    expect(await inspectWebConsoleAppearance({ stateDir })).toBeUndefined();
  });

  it.each([
    ["unknown theme", { theme: "future-theme", name: "Garden" }, null],
    ["unknown field", { theme: "plum", name: "Garden", future: true }, null],
    ["invalid receipt", { theme: "plum", name: "Garden" }, "z".repeat(36)],
  ] as const)("warns and repairs %s settings without refusing startup", async (_case, appearance, requestId) => {
    const original = await start({ theme: "plum", name: "Garden" });
    const { stateDir } = original;
    await original.stop();
    const corrupt = (raw: string) => {
      const db = new DatabaseSync(join(stateDir, "state.sqlite"));
      try { db.prepare("UPDATE settings SET value = ? WHERE key = ?").run(raw, CONSOLE_APPEARANCE_KEY); }
      finally { db.close(); }
    };
    corrupt("not-json");
    expect(await inspectWebConsoleAppearance({ stateDir })).toBeUndefined();
    const warn = vi.fn();
    const seeded = await start({ stateDir, theme: "plum", name: "Garden", appearanceStartupMode: "seed", logger: { warn } });
    expect(await getAppearance(seeded)).toMatchObject({ theme: "plum", displayName: "Garden" });
    expect(warn.mock.calls[0]?.[0]).toContain("Saved console appearance is invalid");
    await seeded.stop();

    corrupt(JSON.stringify({ appearance, requestId }));
    if (requestId !== null) expect(() => parseManagedWebAppearanceStartup(JSON.stringify({
      requestId: randomUUID(), previousRequestId: requestId, replaceTheme: true, replaceName: false,
    }))).toThrow("Invalid managed console appearance startup request");
    // This is the predecessor that web restart reads when publishing its
    // explicit request. An unknown theme is not a storage access failure.
    const prior = await inspectWebConsoleAppearance({ stateDir });
    expect(prior).toBeUndefined();
    const repaired = await start({ stateDir, theme: "terracotta", name: "Garden", logger: { warn }, appearanceStartupMode: {
      requestId: randomUUID(), previousRequestId: null, replaceTheme: true, replaceName: false,
    } });
    expect(await getAppearance(repaired)).toMatchObject({ theme: "terracotta", displayName: "Garden" });
    expect(await inspectWebConsoleAppearance({ stateDir })).toMatchObject({ appearance: { theme: "terracotta", name: "Garden" } });
  });

  it("rejects malformed, cross-origin and missing-origin changes without writing", async () => {
    const handle = await start({ name: "Garden" });
    for (const body of [null, [], {}, { theme: "mint" }, { theme: "plum", name: " " },
      { theme: "plum", name: "x".repeat(81) }, { theme: "plum", name: "a\u202eb" },
      { theme: "plum", name: "\tGarden" }, { theme: "plum", name: "Garden\n" }, { theme: "plum", name: "Garden\u2028" },
      { theme: "plum", monogram: "ABC" }, { theme: "plum", monogram: "×" },
      { theme: "plum", monogram: "ß" }, { theme: "plum", monogram: 42 }, { theme: "plum", extra: true }]) {
      expect((await save(handle, body)).status).toBe(400);
    }
    expect((await save(handle, { theme: "plum" }, "https://fictional.example")).status).toBe(403);
    const missingOrigin = await save(handle, { theme: "plum" }, null);
    expect(missingOrigin.status).toBe(403);
    expect(await missingOrigin.json()).toMatchObject({ error: {
      code: "origin_required", message: "This request requires an exact console origin.",
    } });
    const untrustedHost = new Promise<number | undefined>((resolve, reject) => {
      httpGet(appearanceUrl(handle), { headers: { host: "fictional.example" } }, (response) => {
        response.resume();
        resolve(response.statusCode);
      }).on("error", reject);
    });
    expect(await untrustedHost).toBe(421);
    expect(await getAppearance(handle)).toMatchObject({ appearance: { theme: "evergreen", name: "Garden" } });
  });

  it("atomically preserves another tab’s edits when patching, and validates before writing", async () => {
    const handle = await start({ name: "Garden" });
    const patch = (body: unknown, origin = new URL(handle.url).origin) => fetch(appearanceUrl(handle), {
      method: "PATCH", body: JSON.stringify(body), headers: { "content-type": "application/json", origin },
    });
    expect((await patch({ name: "Kiln", monogram: "k2" })).status).toBe(200);
    expect(await (await patch({ theme: "terracotta" })).json()).toMatchObject({
      appearance: { name: "Kiln", theme: "terracotta", monogram: "K2" },
    });
    expect((await patch({ name: null, theme: "mint" })).status).toBe(400);
    expect((await patch({ unexpected: true })).status).toBe(400);
    expect((await patch({ name: null }, "https://fictional.example")).status).toBe(403);
    expect(await getAppearance(handle)).toMatchObject({ appearance: { name: "Kiln", theme: "terracotta", monogram: "K2" } });
    const cleared = await patch({ name: null, monogram: null });
    expect(await cleared.json()).toMatchObject({ displayName: hostname(), appearance: { theme: "terracotta" } });
    expect(await getAppearance(handle)).toHaveProperty("appearance", { theme: "terracotta" });
  });

  it("updates the install manifest and every theme icon, revalidating changed and unchanged renders", async () => {
    const handle = await start({ name: "Garden" });
    const get = (path: string, init?: RequestInit) => fetch(new URL(path, handle.url), init);
    const before = await get("manifest.webmanifest");
    const first = await before.json() as { icons: { src: string }[] };
    expect(first).toMatchObject({ short_name: "Garden", theme_color: "#141715" });
    expect(before.headers.get("cache-control")).toBe("no-cache, no-transform");
    const original = new Map<string, { bytes: Buffer; etag: string }>();
    for (const [file, type] of Object.entries(ICON_TYPES)) {
      const response = await get(file);
      expect(response.headers.get("content-type")).toContain(type);
      expect(response.headers.get("cache-control")).toBe("no-cache, no-transform");
      const bytes = Buffer.from(await response.arrayBuffer());
      expect(bytes).toEqual(await readFile(join(staticDir, file)));
      original.set(file, { bytes, etag: response.headers.get("etag")! });
    }
    expect((await save(handle, { theme: "ocean", name: "Dock", monogram: "d7" })).status).toBe(200);
    const second = await (await get("manifest.webmanifest")).json() as typeof first;
    expect(second).toMatchObject({ short_name: "Dock", theme_color: "#13191e" });
    expect(second.icons).not.toEqual(first.icons);
    expect(await (await get("api/v1/bootstrap")).json()).toMatchObject({ console: { displayName: "Dock", theme: "ocean" } });
    const preview = await get("console-icon-preview.png?theme=ocean&monogram=D7");
    expect(preview.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await preview.arrayBuffer())).toEqual(Buffer.from(await (await get("icon-192.png")).arrayBuffer()));
    for (const { src } of second.icons) {
      expect(new URL(src, handle.url).pathname).toMatch(/^\/icon-(192|512)\.png$/u);
      expect((await get(src)).status).toBe(200);
    }
    const tagged = new Map<string, Buffer>();
    for (const [file, { bytes, etag }] of original) {
      const response = await get(file, { headers: { "if-none-match": etag } });
      expect(response.status).toBe(200);
      const next = Buffer.from(await response.arrayBuffer());
      expect(next).not.toEqual(bytes);
      if (file.endsWith(".png")) expect(next.subarray(0, 29)).toEqual(bytes.subarray(0, 29));
      tagged.set(file, next);
      expect((await get(file, { headers: { "if-none-match": response.headers.get("etag")!, "cache-control": "max-age=0" } })).status).toBe(304);
    }
    expect((await save(handle, { theme: "ocean", name: "Dock" })).status).toBe(200);
    for (const [file, bytes] of tagged) {
      const next = Buffer.from(await (await get(file)).arrayBuffer());
      expect(next.equals(bytes)).toBe(file === "favicon.ico" || file === "icon.svg");
    }
  });
});
