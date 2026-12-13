#!/usr/bin/env node
/**
 * Builds the unpacked "mono-agent for Chrome" extension into extension/dist.
 *
 * Runs after `tsc` in `@mono-agent/web`'s build: the manifest `key` and the id
 * it must produce come from the package's compiled `browser-extension.js`, so
 * the extension the console serves is always the one whose id the console
 * names in `frame-ancestors` and admits on the relay socket. The output is
 * deterministic: no timestamps, fixed entry names, a sorted manifest.
 *
 * Every build carries its fingerprint (`dist/browser-extension-build.js`):
 * esbuild writes a placeholder at the declared stamp sites, `build.json`
 * declares them, and the placeholder form of every file is hashed and the
 * result stamped in. The worker reports it in its relay `hello`.
 */
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));

/** Chrome permissions the extension needs; see packages/web/BROWSER-RELAY.md. */
export const EXTENSION_PERMISSIONS = Object.freeze(["alarms", "debugger", "scripting", "sidePanel", "storage", "tabGroups", "tabs"]);

/** The one compile-time constant the fingerprint is stamped into (see extension/src/shared.ts). */
const BUILD_DEFINE = "globalThis.__MONO_AGENT_EXTENSION_BUILD__";
/**
 * Where the fingerprint appears, and how often: the worker reports it, and
 * every context compares it with its peers' (generation.ts, content.js,
 * sidepanel.js, options.js). The build fails if any count differs.
 */
export const EXTENSION_STAMP_SITES = Object.freeze({ "background.js": 1, "content.js": 1, "options.js": 1, "sidepanel.js": 1 });

/**
 * @param {{ manifestKey: string, version: string, outDir: string, identity: import("./build.d.mts").ExtensionBuildIdentity }} options
 * @returns {Promise<Record<string, unknown>>} the manifest written
 */
export async function buildExtension({ manifestKey, version, outDir, identity }) {
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  const common = {
    absWorkingDir: here, bundle: true, target: "chrome125", platform: "browser", legalComments: "none",
    charset: "utf8", logLevel: "silent", sourcemap: false, minify: false, outdir: outDir,
    define: { [BUILD_DEFINE]: JSON.stringify(identity.EXTENSION_BUILD_PLACEHOLDER) },
  };
  await build({ ...common, format: "esm", entryPoints: { background: "src/background.ts", sidepanel: "src/sidepanel.ts", options: "src/options.ts" } });
  // Content scripts are classic scripts.
  await build({ ...common, format: "iife", entryPoints: { content: "src/content.ts" } });
  const icons = { 16: "icon-16.png", 32: "icon-32.png", 48: "icon-48.png", 128: "icon-128.png" };
  for (const file of ["sidepanel.html", "options.html", "panel.css", ...Object.values(icons)]) {
    await copyFile(join(here, "static", file), join(outDir, file));
  }
  const manifest = {
    manifest_version: 3,
    name: "mono-agent for Chrome",
    short_name: "mono-agent",
    description: "Your mono-agent console in Chrome's side panel, and a tab group per conversation that its agents can drive.",
    version,
    key: manifestKey,
    minimum_chrome_version: "125",
    permissions: [...EXTENSION_PERMISSIONS],
    host_permissions: ["<all_urls>"],
    background: { service_worker: "background.js", type: "module" },
    side_panel: { default_path: "sidepanel.html" },
    options_ui: { page: "options.html", open_in_tab: true },
    action: { default_title: "Open mono-agent", default_icon: icons },
    icons,
    content_scripts: [{ matches: ["http://*/*", "https://*/*"], js: ["content.js"], run_at: "document_idle", all_frames: false }],
  };
  await writeFile(join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  // Declare the stamp sites, hash the placeholder form, stamp the fingerprint in.
  const record = identity.EXTENSION_BUILD_FILE;
  await writeFile(join(outDir, record), identity.extensionBuildRecord(identity.EXTENSION_BUILD_PLACEHOLDER, { ...EXTENSION_STAMP_SITES, [record]: 1 }));
  const files = [];
  for (const name of (await readdir(outDir)).sort()) files.push({ name, data: await readFile(join(outDir, name)) });
  const stamped = identity.stampExtensionBuild(files);
  for (const file of stamped.files) await writeFile(join(outDir, file.name), file.data);
  return manifest;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { CHROME_EXTENSION_ID, CHROME_EXTENSION_MANIFEST_KEY, chromeExtensionIdFromManifestKey } = await import("../dist/browser-extension.js");
  const identity = await import("../dist/browser-extension-build.js");
  const id = chromeExtensionIdFromManifestKey(CHROME_EXTENSION_MANIFEST_KEY);
  if (id !== CHROME_EXTENSION_ID) throw new Error(`The manifest key yields extension id ${id}, not the pinned ${CHROME_EXTENSION_ID}.`);
  const { version } = JSON.parse(await readFile(join(here, "..", "package.json"), "utf8"));
  const outDir = join(here, "dist");
  await buildExtension({ manifestKey: CHROME_EXTENSION_MANIFEST_KEY, version, outDir, identity });
  const files = [];
  for (const name of (await readdir(outDir)).sort()) files.push({ name, data: await readFile(join(outDir, name)) });
  const verified = identity.verifyExtensionBuild(files);
  if (!verified.ok) throw new Error(`The built extension does not verify: ${verified.reason}.`);
  process.stdout.write(`mono-agent for Chrome ${version} (${id}) build ${verified.build.slice(0, 12)} -> extension/dist\n`);
}
