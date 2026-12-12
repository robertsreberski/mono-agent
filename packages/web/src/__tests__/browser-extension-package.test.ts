import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";

import { afterEach, describe, expect, it } from "vitest";

import { buildExtension, EXTENSION_PERMISSIONS } from "../../extension/build.mjs";
import { CHROME_EXTENSION_ID, CHROME_EXTENSION_MANIFEST_KEY, chromeExtensionIdFromManifestKey } from "../browser-extension.js";
import { describeExtensionPackage, extensionPackageForViewer, extensionPackageZip, loopbackConsoleUrl, zipArchive } from "../browser-extension-package.js";
import { startWebServer, type WebServerHandle } from "../server.js";
import { temporaryRoot } from "./helpers.js";

const roots: string[] = [];
const servers: WebServerHandle[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function built(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "mono-agent-extension-build-"));
  roots.push(root);
  await buildExtension({ manifestKey: CHROME_EXTENSION_MANIFEST_KEY, version: "0.30.1", outDir: join(root, "dist") });
  return join(root, "dist");
}

/** Entry names and inflated contents of a zip, read from its central directory. */
function unzip(zip: Buffer): Map<string, Buffer> {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const files = new Map<string, Buffer>();
  let offset = zip.readUInt32LE(end + 16);
  for (let index = 0; index < zip.readUInt16LE(end + 10); index += 1) {
    const method = zip.readUInt16LE(offset + 10);
    const size = zip.readUInt32LE(offset + 20);
    const nameLength = zip.readUInt16LE(offset + 28);
    const local = zip.readUInt32LE(offset + 42);
    const name = zip.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const body = zip.subarray(start, start + size);
    files.set(name, method === 8 ? inflateRawSync(body) : Buffer.from(body));
    offset += 46 + nameLength + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
  }
  return files;
}

/** A GET with a chosen Host header (fetch does not let a caller set one). */
async function rawGet(port: number, path: string, host: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, headers: { host } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("set-up for one viewer", () => {
  it("offers the folder and the loopback address only on this computer, and only when the console listens there", () => {
    const build = { id: CHROME_EXTENSION_ID, available: true, version: "0.30.1", directory: "/opt/example/extension/dist", permissions: ["tabs"], hostPermissions: ["<all_urls>"] };
    expect(extensionPackageForViewer(build, { local: true, bound: { address: "0.0.0.0", port: 5050 }, platform: "darwin" }))
      .toMatchObject({ directory: "/opt/example/extension/dist", consoleUrl: "http://localhost:5050", hostPlatform: "mac", local: true });
    expect(extensionPackageForViewer(build, { local: true, bound: { address: "127.0.0.1", port: 6060 }, platform: "linux" }))
      .toMatchObject({ consoleUrl: "http://localhost:6060", hostPlatform: "linux" });
    expect(extensionPackageForViewer(build, { local: true, bound: { address: "::", port: 6061 }, platform: "win32" }))
      .toMatchObject({ consoleUrl: "http://localhost:6061", hostPlatform: "win" });
    // Bound only to another interface: Chrome on this computer cannot connect by its loopback address.
    expect(loopbackConsoleUrl({ address: "100.64.0.7", port: 5050 })).toBeNull();
    expect(extensionPackageForViewer(build, { local: true, bound: { address: "100.64.0.7", port: 5050 }, platform: "darwin" }))
      .toMatchObject({ directory: "/opt/example/extension/dist", consoleUrl: null, local: true });
    // Another device: no folder and no OS, but where set-up opens on the console's computer.
    expect(extensionPackageForViewer(build, { local: false, bound: { address: "0.0.0.0", port: 6060 }, platform: "darwin" }))
      .toMatchObject({ directory: null, consoleUrl: "http://localhost:6060", hostPlatform: null, local: false, version: "0.30.1", permissions: ["tabs"], features: ["focus", "probe", "share"] });
    expect(extensionPackageForViewer({ ...build, available: false, version: null, directory: null, permissions: [], hostPermissions: [] },
      { local: true, bound: { address: "0.0.0.0", port: 5050 }, platform: "darwin" })).toMatchObject({ available: false, features: [] });
  });
});

describe("the mono-agent for Chrome build", () => {
  it("writes the pinned key, so Chrome gives the unpacked extension the id the console trusts", async () => {
    const dir = await built();
    const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
    expect(chromeExtensionIdFromManifestKey(manifest.key as string)).toBe(CHROME_EXTENSION_ID);
    expect(manifest).toMatchObject({
      manifest_version: 3, version: "0.30.1", minimum_chrome_version: "125",
      permissions: ["alarms", "debugger", "scripting", "sidePanel", "storage", "tabGroups", "tabs"],
      host_permissions: ["<all_urls>"],
      background: { service_worker: "background.js", type: "module" },
      side_panel: { default_path: "sidepanel.html" },
      options_ui: { page: "options.html", open_in_tab: true },
      content_scripts: [{ matches: ["http://*/*", "https://*/*"], js: ["content.js"], run_at: "document_idle", all_frames: false }],
    });
    expect(manifest.permissions).toEqual([...EXTENSION_PERMISSIONS]);
    expect((await readdir(dir)).sort()).toEqual(["background.js", "content.js", "icon-128.png", "icon-16.png", "icon-32.png", "icon-48.png", "manifest.json", "options.html", "options.js", "panel.css", "sidepanel.html", "sidepanel.js"]);
    // The content script is a classic script; the worker and pages are modules.
    expect(await readFile(join(dir, "content.js"), "utf8")).not.toMatch(/^\s*(?:import|export)\s/mu);
    const panel = await readFile(join(dir, "sidepanel.html"), "utf8");
    expect(panel).toContain('allow="microphone; clipboard-read; clipboard-write"');
    // Pick feedback sits in the panel's own bar; nothing is laid over the framed console's composer.
    expect(panel).toMatch(/<header class="bar">(?:(?!<\/header>)[\s\S])*id="status"[\s\S]*<\/header>/u);
    expect(panel.slice(panel.indexOf("</main>"))).not.toMatch(/<(?!\/main>|script\b|\/body>|\/html>)[a-z]/u);
  });

  it("ships a matching PNG for each toolbar and extension icon size", async () => {
    const dir = await built();
    const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
    for (const size of [16, 32, 48, 128]) {
      const file = `icon-${size}.png`;
      expect(manifest.action.default_icon[size]).toBe(file);
      expect(manifest.icons[size]).toBe(file);
      const png = await readFile(join(dir, file));
      expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([size, size]);
    }
  });

  it("is deterministic", async () => {
    const first = await built();
    const second = await built();
    for (const name of await readdir(first)) expect(await readFile(join(second, name)), name).toEqual(await readFile(join(first, name)));
    expect((await extensionPackageZip(first))?.zip).toEqual((await extensionPackageZip(second))?.zip);
  });
});

describe("serving the build (D1)", () => {
  it("describes and zips a valid build, and offers nothing for a missing or foreign one", async () => {
    const dir = await built();
    expect(await describeExtensionPackage(dir)).toEqual({
      id: CHROME_EXTENSION_ID, available: true, version: "0.30.1", directory: dir,
      permissions: [...EXTENSION_PERMISSIONS], hostPermissions: ["<all_urls>"],
    });
    const zip = await extensionPackageZip(dir);
    const files = unzip(zip!.zip);
    expect([...files.keys()].every((name) => name.startsWith("mono-agent-for-chrome/"))).toBe(true);
    expect(files.get("mono-agent-for-chrome/background.js")).toEqual(await readFile(join(dir, "background.js")));
    expect(JSON.parse(files.get("mono-agent-for-chrome/manifest.json")!.toString("utf8")).key).toBe(CHROME_EXTENSION_MANIFEST_KEY);

    const missing = join(dir, "..", "nothing-here");
    expect(await describeExtensionPackage(missing)).toEqual({ id: CHROME_EXTENSION_ID, available: false, version: null, directory: null, permissions: [], hostPermissions: [] });
    expect(await extensionPackageZip(missing)).toBeUndefined();
    const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
    await writeFile(join(dir, "manifest.json"), JSON.stringify({ ...manifest, key: "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAexample" }));
    expect((await describeExtensionPackage(dir)).available).toBe(false);
  });

  it("writes stored and deflated entries a zip reader can read", () => {
    const files = unzip(zipArchive([
      { name: "a/tiny.txt", data: Buffer.from("x") },
      { name: "a/repeat.txt", data: Buffer.from("example ".repeat(500)) },
    ]));
    expect(files.get("a/tiny.txt")?.toString()).toBe("x");
    expect(files.get("a/repeat.txt")?.toString()).toBe("example ".repeat(500));
  });

  it("serves the package description and the download from the console", async () => {
    const dir = await built();
    const root = await temporaryRoot("mono-agent-extension-serve-");
    roots.push(root);
    const handle = await startWebServer({
      host: "127.0.0.1", port: 0, stateDir: join(root, "state"), staticDir: root, extensionDir: dir,
      discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [], allowedHosts: ["console.example"],
    });
    servers.push(handle);
    const base = `http://127.0.0.1:${String(handle.port)}`;
    const info = await fetch(`${base}/api/v1/browser/extension-package`);
    expect(info.status).toBe(200);
    // This computer: the folder, the address Chrome reaches the console at, and the OS for its folder shortcut.
    expect(await info.json()).toEqual({
      id: CHROME_EXTENSION_ID, available: true, version: "0.30.1", directory: dir,
      permissions: [...EXTENSION_PERMISSIONS], hostPermissions: ["<all_urls>"],
      local: true, consoleUrl: `http://localhost:${String(handle.port)}`, defaultConsoleUrl: "http://localhost:5050",
      hostPlatform: process.platform === "darwin" ? "mac" : process.platform === "win32" ? "win" : process.platform === "linux" ? "linux" : null,
      features: ["focus", "probe", "share"],
    });
    // Another device (here: a proxy on this computer serving another host name) never sees a local path.
    const remote = JSON.parse(await rawGet(handle.port, "/api/v1/browser/extension-package", "console.example")) as Record<string, unknown>;
    expect(remote).toMatchObject({ available: true, version: "0.30.1", directory: null, local: false, consoleUrl: `http://localhost:${String(handle.port)}`, hostPlatform: null });
    expect(JSON.stringify(remote)).not.toContain(dir);
    const download = await fetch(`${base}/api/v1/browser/extension-package/download`);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toBe("application/zip");
    expect(download.headers.get("content-disposition")).toBe('attachment; filename="mono-agent-for-chrome-0.30.1.zip"');
    expect(unzip(Buffer.from(await download.arrayBuffer())).has("mono-agent-for-chrome/manifest.json")).toBe(true);
  });

  it("answers 404 for the download when the console has no build", async () => {
    const root = await temporaryRoot("mono-agent-extension-missing-");
    roots.push(root);
    const handle = await startWebServer({
      host: "127.0.0.1", port: 0, stateDir: join(root, "state"), staticDir: root, extensionDir: join(root, "none"),
      discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [],
    });
    servers.push(handle);
    const base = `http://127.0.0.1:${String(handle.port)}`;
    expect(await (await fetch(`${base}/api/v1/browser/extension-package`)).json()).toMatchObject({ available: false });
    const download = await fetch(`${base}/api/v1/browser/extension-package/download`);
    expect(download.status).toBe(404);
    expect(await download.json()).toMatchObject({ error: { code: "browser_extension_unavailable" } });
  });
});
