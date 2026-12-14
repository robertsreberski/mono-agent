import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { buildExtension } from "../../extension/build.mjs";
import * as identity from "../browser-extension-build.js";
import { EXTENSION_BUILD_PLACEHOLDER, extensionBuildRecord, stampExtensionBuild } from "../browser-extension-build.js";
import { CHROME_EXTENSION_MANIFEST_KEY } from "../browser-extension.js";
import { extensionPackageZip } from "../browser-extension-package.js";
import {
  createStableFolderPublication, type WebStableExtensionConsole, type WebStableExtensionHost, type WebStableExtensionPreparation,
} from "../browser-extension-stable-folder.js";
import { startWebServer, type WebServerHandle } from "../server.js";
import { temporaryRoot } from "./helpers.js";

/**
 * The managed console's one publication of the stable Chrome folder per
 * start, and the status Settings reads, against fictional builds in private
 * fixture homes only (never the account home). The host adapter is a test
 * double here; the managed macOS host and its authority are app's.
 */

const roots: string[] = [];
const servers: WebServerHandle[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

interface Fixture {
  readonly base: string;
  readonly home: string;
  readonly stable: string;
  readonly files: ReadonlyMap<string, Buffer>;
  readonly build: string;
}

async function fixture(variant = "a"): Promise<Fixture> {
  const base = await temporaryRoot("mono-agent-stable-folder-");
  roots.push(base);
  const home = join(base, "home");
  await mkdir(home, { mode: 0o700 });
  const manifest = {
    manifest_version: 3, name: "Example extension", version: "1.0.0", key: CHROME_EXTENSION_MANIFEST_KEY,
    background: { service_worker: "background.js", type: "module" },
  };
  const stamped = stampExtensionBuild([
    { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest)) },
    { name: "background.js", data: Buffer.from(`const build = "${EXTENSION_BUILD_PLACEHOLDER}"; // ${variant}\n`) },
    { name: "build.json", data: Buffer.from(extensionBuildRecord(EXTENSION_BUILD_PLACEHOLDER, { "background.js": 1, "build.json": 1 })) },
  ]);
  return {
    base, home, stable: join(home, ".mono-agent", "extensions", "chrome"),
    files: new Map(stamped.files.map((file) => [file.name, Buffer.from(file.data)])), build: stamped.build,
  };
}

/** A host that prepares the fixture home's authority (each answer counted) and the fixture build. */
function host(f: Fixture, options: { readonly confirm?: () => Promise<void> | void; readonly prepared?: (console: WebStableExtensionConsole) => Promise<WebStableExtensionPreparation> } = {}) {
  const calls = { prepare: 0, confirm: 0 };
  let given: WebStableExtensionConsole | undefined;
  const adapter: WebStableExtensionHost = {
    prepare: async (console) => {
      calls.prepare += 1;
      given = console;
      if (options.prepared !== undefined) return await options.prepared(console);
      return {
        ok: true,
        authority: { home: f.home, confirm: async () => { calls.confirm += 1; await options.confirm?.(); } },
        files: f.files,
      };
    },
  };
  return { adapter, calls, console: () => given };
}

const settled = async (read: () => { status: string }): Promise<void> => {
  for (let attempt = 0; attempt < 200 && read().status === "pending"; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
};

describe("one console start's stable folder", () => {
  it("is unsupported without the managed host, and then publishes nothing and waits for nothing", async () => {
    const publication = createStableFolderPublication(undefined, { held: () => true });
    publication.start();
    await publication.drain(1_000);
    expect(publication.view(true)).toEqual({ status: "unsupported", build: null, reason: null, path: null });
  });

  it("publishes once, and says verified with the build the folder names, and the folder only to this computer", async () => {
    const f = await fixture();
    const h = host(f);
    const publication = createStableFolderPublication(h.adapter, { held: () => true });
    expect(publication.view(true)).toMatchObject({ status: "pending", build: null, path: null });
    publication.start();
    publication.start();
    await settled(() => publication.view(true));
    expect(h.calls.prepare).toBe(1);
    expect(publication.view(true)).toEqual({ status: "verified", build: f.build, reason: null, path: f.stable });
    expect(publication.view(false)).toEqual({ status: "verified", build: f.build, reason: null, path: null });
    expect(JSON.parse(await readFile(join(f.stable, "manifest.json"), "utf8")).background.service_worker).toBe(`b/${f.build}/background.js`);
    // The next console start finds the folder current, and says verified again.
    const next = createStableFolderPublication(host(f).adapter, { held: () => true });
    next.start();
    await settled(() => next.view(true));
    expect(next.view(true)).toMatchObject({ status: "verified", build: f.build });
  });

  it.each([
    ["the host refuses with a known reason", { prepared: async () => ({ ok: false as const, reason: "not_serving_console" }) }, "not_serving_console"],
    ["the host refuses with a reason it should not have", { prepared: async () => ({ ok: false as const, reason: "/a/path/that/must/not/show" }) }, "internal_error"],
    ["the host fails", { prepared: async () => { throw new Error("/a/path/that/must/not/show"); } }, "internal_error"],
    ["the host's authority is lost", { confirm: () => { throw new Error("lost"); } }, "authority_lost"],
  ])("says refused when %s, claims no build and writes nothing", async (_label, options, reason) => {
    const f = await fixture();
    const warn = vi.fn();
    const publication = createStableFolderPublication(host(f, options).adapter, { held: () => true }, { warn });
    publication.start();
    await settled(() => publication.view(true));
    expect(publication.view(true)).toEqual({ status: "refused", build: null, reason, path: null });
    expect(await readdir(f.home)).toEqual([]);
    expect(warn).toHaveBeenCalledWith("The stable Chrome extension folder was left as it was.", { reason });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("/a/path");
  });

  it("asks its own console before and after every answer of the host's authority", async () => {
    const f = await fixture();
    let live = true;
    let answers = 0;
    // The console stops while the host answers for the second time.
    const h = host(f, { confirm: () => { answers += 1; if (answers === 2) live = false; } });
    const publication = createStableFolderPublication(h.adapter, { held: () => live });
    publication.start();
    await settled(() => publication.view(true));
    expect(publication.view(true)).toMatchObject({ status: "refused", reason: "authority_lost" });
    expect(answers).toBe(2);
    // The console's own liveness is what the host receives to build its authority on.
    expect(h.console()?.held()).toBe(false);
  });

  it("says uncertain, never verified or current, when the folder may have changed and could not be read back", async () => {
    const f = await fixture();
    let renamed = false;
    // The answer for the final record update arrives after someone rewrote the pointer.
    const h = host(f, {
      confirm: async () => {
        const names = await readdir(f.stable).catch(() => [] as string[]);
        if (!renamed && names.includes("manifest.json")) {
          renamed = true;
          const { writeFile } = await import("node:fs/promises");
          await writeFile(join(f.stable, "manifest.json"), "{\"fictional\":\"race\"}\n");
        }
      },
    });
    const publication = createStableFolderPublication(h.adapter, { held: () => true });
    publication.start();
    await settled(() => publication.view(true));
    expect(publication.view(true)).toEqual({ status: "uncertain", build: null, reason: null, path: null });
  });

  it("waits no longer than its bound for a publication that does not end", async () => {
    const f = await fixture();
    const h = host(f, { prepared: () => new Promise<never>(() => undefined) });
    const publication = createStableFolderPublication(h.adapter, { held: () => true });
    publication.start();
    const started = Date.now();
    await publication.drain(50);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(publication.view(true).status).toBe("pending");
  });
});

/** A GET with a chosen Host header (fetch does not let a caller set one). */
async function rawGet(port: number, path: string, hostHeader: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, headers: { host: hostHeader } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("the console's stable folder", () => {
  async function serve(f: Fixture, stableExtension: WebStableExtensionHost | undefined) {
    const dir = join(f.base, "extension");
    await buildExtension({ manifestKey: CHROME_EXTENSION_MANIFEST_KEY, version: "0.30.1", outDir: dir, identity });
    const handle = await startWebServer({
      host: "127.0.0.1", port: 0, stateDir: join(f.base, "state"), staticDir: f.base, extensionDir: dir,
      discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [], allowedHosts: ["console.example"],
      ...(stableExtension === undefined ? {} : { stableExtension }),
    });
    servers.push(handle);
    const base = `http://127.0.0.1:${String(handle.port)}`;
    const view = async () => ((await (await fetch(`${base}/api/v1/browser/extension-package`)).json()) as { stableFolder: { status: string } }).stableFolder;
    return { handle, base, dir, view };
  }

  it("starts without waiting for it, publishes after listening, and keeps the flat download as it was", async () => {
    const f = await fixture();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = host(f);
    const adapter: WebStableExtensionHost = { prepare: async (console) => { await gate; return await h.adapter.prepare(console); } };
    const s = await serve(f, adapter);
    // Listening already, the publication still waits on its host.
    expect(await s.view()).toEqual({ status: "pending", build: null, reason: null, path: null });
    expect(h.console()).toBeUndefined();
    release!();
    for (let attempt = 0; attempt < 200 && (await s.view()).status === "pending"; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await s.view()).toEqual({ status: "verified", build: f.build, reason: null, path: f.stable });
    const remote = JSON.parse(await rawGet(s.handle.port, "/api/v1/browser/extension-package", "console.example")) as Record<string, unknown>;
    expect(remote.stableFolder).toEqual({ status: "verified", build: f.build, reason: null, path: null });
    expect(JSON.stringify(remote)).not.toContain(f.home);
    // The download is the console's own flat build, untouched by the stable folder.
    const download = Buffer.from(await (await fetch(`${s.base}/api/v1/browser/extension-package/download`)).arrayBuffer());
    expect(download.equals((await extensionPackageZip(s.dir))!.zip)).toBe(true);
    // The console's liveness: held while it serves, not once it stops.
    expect(h.console()?.held()).toBe(true);
    await s.handle.stop();
    expect(h.console()?.held()).toBe(false);
  });

  it("publishes nothing once it stops, even when its host answers after that", async () => {
    const f = await fixture();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = host(f);
    const s = await serve(f, { prepare: async (console) => { await gate; return await h.adapter.prepare(console); } });
    const stopping = s.handle.stop();
    release!();
    await stopping;
    expect(h.calls.prepare).toBe(1);
    expect(await readdir(f.home)).toEqual([]);
  });

  it("lets a publication in progress end before its lease is released when it stops", async () => {
    const f = await fixture();
    const warn = vi.fn();
    let waiting: (() => void) | undefined;
    let slow = false;
    // The host's third answer is slow, and the console stops meanwhile.
    const h = host(f, { confirm: async () => {
      if (h.calls.confirm !== 3) return;
      await new Promise<void>((resolve) => { waiting = resolve; slow = true; });
    } });
    const dir = join(f.base, "extension");
    await buildExtension({ manifestKey: CHROME_EXTENSION_MANIFEST_KEY, version: "0.30.1", outDir: dir, identity });
    const handle = await startWebServer({
      host: "127.0.0.1", port: 0, stateDir: join(f.base, "state"), staticDir: f.base, extensionDir: dir,
      discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [], stableExtension: h.adapter, logger: { warn },
    });
    for (let attempt = 0; attempt < 200 && !slow; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(slow).toBe(true);
    const stopped = handle.stop();
    setTimeout(() => waiting?.(), 100);
    await stopped;
    // It ended (refused at its next check of the console) before stop returned, not after.
    expect(warn).toHaveBeenCalledWith("The stable Chrome extension folder was left as it was.", { reason: "authority_lost" });
  });

  it("never asks its host when the console fails to listen", async () => {
    const f = await fixture();
    const first = await serve(f, undefined);
    const h = host(f);
    const second = await temporaryRoot("mono-agent-stable-folder-busy-");
    roots.push(second);
    await expect(startWebServer({
      host: "127.0.0.1", port: first.handle.port, stateDir: join(second, "state"), staticDir: second, extensionDir: first.dir,
      discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [], stableExtension: h.adapter,
    })).rejects.toThrow();
    expect(h.calls.prepare).toBe(0);
  });

  it("says unsupported for a console without the managed host, and changes nothing else", async () => {
    const f = await fixture();
    const s = await serve(f, undefined);
    const info = await (await fetch(`${s.base}/api/v1/browser/extension-package`)).json() as Record<string, unknown>;
    expect(info).toMatchObject({ available: true, directory: s.dir, local: true });
    expect(info.stableFolder).toEqual({ status: "unsupported", build: null, reason: null, path: null });
    expect(await readdir(f.home)).toEqual([]);
  });
});
