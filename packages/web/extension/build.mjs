#!/usr/bin/env node
/**
 * Builds the unpacked "mono-agent for Chrome" extension into extension/dist.
 *
 * Runs after `tsc` in `@mono-agent/web`'s build: the manifest `key` and the id
 * it must produce come from the package's compiled `browser-extension.js`, so
 * the extension the console serves is always the one whose id the console
 * names in `frame-ancestors` and admits on the relay socket. The output is
 * deterministic: no timestamps, fixed entry names, a sorted manifest.
 */
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));

/** Chrome permissions the extension needs; see packages/web/BROWSER-RELAY.md. */
export const EXTENSION_PERMISSIONS = Object.freeze(["alarms", "debugger", "scripting", "sidePanel", "storage", "tabGroups", "tabs"]);

/**
 * @param {{ manifestKey: string, version: string, outDir: string }} options
 * @returns {Promise<Record<string, unknown>>} the manifest written
 */
export async function buildExtension({ manifestKey, version, outDir }) {
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  const common = {
    absWorkingDir: here, bundle: true, target: "chrome125", platform: "browser", legalComments: "none",
    charset: "utf8", logLevel: "silent", sourcemap: false, minify: false, outdir: outDir,
  };
  await build({ ...common, format: "esm", entryPoints: { background: "src/background.ts", sidepanel: "src/sidepanel.ts", options: "src/options.ts" } });
  // Content scripts are classic scripts.
  await build({ ...common, format: "iife", entryPoints: { content: "src/content.ts" } });
  for (const file of ["sidepanel.html", "options.html", "panel.css"]) await copyFile(join(here, "static", file), join(outDir, file));
  await copyFile(join(here, "..", "webapp", "public", "icon-192.png"), join(outDir, "icon.png"));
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
    action: { default_title: "Open mono-agent", default_icon: { 16: "icon.png", 32: "icon.png" } },
    icons: { 16: "icon.png", 48: "icon.png", 128: "icon.png" },
    content_scripts: [{ matches: ["http://*/*", "https://*/*"], js: ["content.js"], run_at: "document_idle", all_frames: false }],
  };
  await writeFile(join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { CHROME_EXTENSION_ID, CHROME_EXTENSION_MANIFEST_KEY, chromeExtensionIdFromManifestKey } = await import("../dist/browser-extension.js");
  const id = chromeExtensionIdFromManifestKey(CHROME_EXTENSION_MANIFEST_KEY);
  if (id !== CHROME_EXTENSION_ID) throw new Error(`The manifest key yields extension id ${id}, not the pinned ${CHROME_EXTENSION_ID}.`);
  const { version } = JSON.parse(await readFile(join(here, "..", "package.json"), "utf8"));
  await buildExtension({ manifestKey: CHROME_EXTENSION_MANIFEST_KEY, version, outDir: join(here, "dist") });
  process.stdout.write(`mono-agent for Chrome ${version} (${id}) -> extension/dist\n`);
}
