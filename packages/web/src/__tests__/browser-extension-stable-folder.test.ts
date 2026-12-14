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

/**
 * The file system as the publisher sees it, watched while armed: every call
 * (and every call on a file it opened) is counted, every change is noted with
 * the console's liveness at the moment it was handed to the OS, and a test
 * may stop the console while any one call is under way (`stopAt`, counted
 * from arming, or the first call `stopWhen` picks).
 */
const watch = vi.hoisted(() => ({
  armed: false,
  live: true,
  calls: 0,
  stopAt: 0,
  /** Stop on the event loop's next turn after the chosen call, not during it: a stop between two turns. */
  deferred: false,
  stopWhen: undefined as ((call: { readonly name: string; readonly path: string; readonly to: string; readonly flags: number }) => boolean) | undefined,
  changes: [] as Array<{ readonly name: string; readonly path: string; readonly to: string; readonly live: boolean; readonly at: number }>,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  const { constants } = await import("node:fs");
  const writing = constants.O_WRONLY | constants.O_RDWR | constants.O_CREAT | constants.O_TRUNC | constants.O_APPEND;
  type Call = (...args: any[]) => Promise<unknown>;
  const watched = (name: string, call: Call, change: (args: unknown[]) => boolean, path: (args: unknown[]) => string): Call =>
    async (...args: unknown[]) => {
      if (!watch.armed) return await call(...args);
      const index = ++watch.calls;
      const seen = { name, path: path(args), to: typeof args[1] === "string" ? args[1] : "", flags: typeof args[1] === "number" ? args[1] : 0 };
      if (change(args)) watch.changes.push({ name, path: seen.path, to: seen.to, live: watch.live, at: index });
      try {
        return await call(...args);
      } finally {
        // The console stops while this call is under way (or right after it, on the next turn).
        if (index === watch.stopAt || (watch.stopWhen !== undefined && watch.stopWhen(seen))) {
          watch.stopWhen = undefined;
          if (watch.deferred) setImmediate(() => { if (watch.armed) watch.live = false; });
          else watch.live = false;
        }
      }
    };
  const first = (args: unknown[]): string => String(args[0]);
  const opening = watched("open", fs.open, (args) => (typeof args[1] === "number" ? (args[1] & writing) !== 0 : args[1] !== undefined && args[1] !== "r"), first);
  return {
    ...fs,
    lstat: watched("lstat", fs.lstat, () => false, first),
    readdir: watched("readdir", fs.readdir, () => false, first),
    realpath: watched("realpath", fs.realpath, () => false, first),
    mkdir: watched("mkdir", fs.mkdir, () => true, first),
    rename: watched("rename", fs.rename, () => true, first),
    rmdir: watched("rmdir", fs.rmdir, () => true, first),
    unlink: watched("unlink", fs.unlink, () => true, first),
    open: async (...args: unknown[]) => {
      const handle = await opening(...args);
      if (!watch.armed) return handle;
      const methods = handle as Record<string, Call>;
      for (const [method, change] of [["read", false], ["stat", false], ["sync", false], ["write", true], ["writeFile", true], ["truncate", true]] as const) {
        const original = methods[method]!.bind(handle);
        methods[method] = watched(`handle.${method}`, original, () => change, () => String(args[0]));
      }
      return handle;
    },
  };
});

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

interface Variant {
  readonly files: ReadonlyMap<string, Buffer>;
  readonly build: string;
}

/** A fictional flat build, distinct per variant. */
function variant(name: string): Variant {
  const manifest = {
    manifest_version: 3, name: "Example extension", version: "1.0.0", key: CHROME_EXTENSION_MANIFEST_KEY,
    background: { service_worker: "background.js", type: "module" },
  };
  const stamped = stampExtensionBuild([
    { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest)) },
    { name: "background.js", data: Buffer.from(`const build = "${EXTENSION_BUILD_PLACEHOLDER}"; // ${name}\n`) },
    { name: "build.json", data: Buffer.from(extensionBuildRecord(EXTENSION_BUILD_PLACEHOLDER, { "background.js": 1, "build.json": 1 })) },
  ]);
  return { files: new Map(stamped.files.map((file) => [file.name, Buffer.from(file.data)])), build: stamped.build };
}

async function fixture(name = "a"): Promise<Fixture> {
  const base = await temporaryRoot("mono-agent-stable-folder-");
  roots.push(base);
  const home = join(base, "home");
  await mkdir(home, { mode: 0o700 });
  return { base, home, stable: join(home, ".mono-agent", "extensions", "chrome"), ...variant(name) };
}

/** A host that prepares the fixture home's authority (each answer counted) and the fixture build (or `files`). */
function host(f: Fixture, options: {
  readonly confirm?: () => Promise<void> | void;
  readonly prepared?: (console: WebStableExtensionConsole) => Promise<WebStableExtensionPreparation>;
  readonly files?: ReadonlyMap<string, Buffer>;
} = {}) {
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
        files: options.files ?? f.files,
      };
    },
  };
  return { adapter, calls, console: () => given };
}

/** A console as live as `held` says, whose stop signal never fires. */
const alive = (held: () => boolean): WebStableExtensionConsole => ({ held, signal: new AbortController().signal });

/** What a refusal logs: only that the folder's pointer was not replaced, never that nothing at all changed. */
const REFUSED = "The stable Chrome extension folder was not switched to this console's build: its manifest.json was not replaced.";

const settled = async (read: () => { status: string }): Promise<void> => {
  for (let attempt = 0; attempt < 200 && read().status === "pending"; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
};

describe("one console start's stable folder", () => {
  it("is unsupported without the managed host, and then publishes nothing and waits for nothing", async () => {
    const publication = createStableFolderPublication(undefined, alive(() => true));
    publication.start();
    await publication.drain(1_000);
    expect(publication.view(true)).toEqual({ status: "unsupported", build: null, reason: null, path: null });
  });

  it("publishes once, and says verified with the build the folder names, and the folder only to this computer", async () => {
    const f = await fixture();
    const h = host(f);
    const publication = createStableFolderPublication(h.adapter, alive(() => true));
    expect(publication.view(true)).toMatchObject({ status: "pending", build: null, path: null });
    publication.start();
    publication.start();
    await settled(() => publication.view(true));
    expect(h.calls.prepare).toBe(1);
    expect(publication.view(true)).toEqual({ status: "verified", build: f.build, reason: null, path: f.stable });
    expect(publication.view(false)).toEqual({ status: "verified", build: f.build, reason: null, path: null });
    expect(JSON.parse(await readFile(join(f.stable, "manifest.json"), "utf8")).background.service_worker).toBe(`b/${f.build}/background.js`);
    // The next console start finds the folder current, and says verified again.
    const next = createStableFolderPublication(host(f).adapter, alive(() => true));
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
    const publication = createStableFolderPublication(host(f, options).adapter, alive(() => true), { warn });
    publication.start();
    await settled(() => publication.view(true));
    expect(publication.view(true)).toEqual({ status: "refused", build: null, reason, path: null });
    expect(await readdir(f.home)).toEqual([]);
    expect(warn).toHaveBeenCalledWith(REFUSED, { reason });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("/a/path");
  });

  it("asks its own console before and after every answer of the host's authority", async () => {
    const f = await fixture();
    let live = true;
    let answers = 0;
    // The console stops while the host answers for the second time.
    const h = host(f, { confirm: () => { answers += 1; if (answers === 2) live = false; } });
    const publication = createStableFolderPublication(h.adapter, alive(() => live));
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
    const publication = createStableFolderPublication(h.adapter, alive(() => true));
    publication.start();
    await settled(() => publication.view(true));
    expect(publication.view(true)).toEqual({ status: "uncertain", build: null, reason: null, path: null });
  });

  it("waits no longer than its bound for a publication that does not end", async () => {
    const f = await fixture();
    const h = host(f, { prepared: () => new Promise<never>(() => undefined) });
    const publication = createStableFolderPublication(h.adapter, alive(() => true));
    publication.start();
    const started = Date.now();
    await publication.drain(50);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(publication.view(true).status).toBe("pending");
  });
});

describe("a console that stops while its folder is being changed", () => {
  type Seen = { readonly name: string; readonly path: string; readonly to: string; readonly flags: number };
  const pointerOf = (f: Fixture): string => join(f.stable, "manifest.json");
  const promotes = (f: Fixture) => (change: { readonly name: string; readonly to: string }): boolean => change.name === "rename" && change.to === pointerOf(f);
  /** Opening the staged pointer, or a staged build file, for reading: the last checks before the rename. */
  const readingStagedPointer = (call: Seen): boolean => call.name === "open" && /\/manifest\.json\.tmp-[0-9a-f]{32}$/u.test(call.path) && (call.flags & 3) === 0;
  const readingStagedBuild = (call: Seen): boolean => call.name === "open" && /\/\.staging-[0-9a-f]{32}\/[^/]+$/u.test(call.path) && (call.flags & 3) === 0;

  function arm(stop: number | ((call: Seen) => boolean), deferred = false): void {
    Object.assign(watch, {
      armed: true, live: true, calls: 0, changes: [], deferred,
      stopAt: typeof stop === "number" ? stop : 0, stopWhen: typeof stop === "number" ? undefined : stop,
    });
  }
  function disarm(): { readonly calls: number; readonly stopped: boolean; readonly late: ReadonlyArray<{ readonly name: string; readonly path: string }>; readonly changes: typeof watch.changes } {
    const seen = {
      calls: watch.calls, stopped: !watch.live, changes: [...watch.changes],
      late: watch.changes.filter((change) => !change.live).map(({ name, path }) => ({ name, path })),
    };
    Object.assign(watch, { armed: false, live: true, calls: 0, changes: [], stopAt: 0, deferred: false, stopWhen: undefined });
    return seen;
  }
  afterEach(() => { disarm(); });

  /** One console start against the watched file system, its console exactly as live as `watch.live`. */
  async function start(f: Fixture, target: Variant = f) {
    const publication = createStableFolderPublication(host(f, { files: target.files }).adapter, alive(() => watch.live));
    publication.start();
    await publication.drain(10_000);
    return publication.view(true);
  }

  it("never promotes the staged pointer when the console stops while it is read, and says refused", async () => {
    const f = await fixture();
    arm(readingStagedPointer);
    const view = await start(f);
    const seen = disarm();
    expect(seen.stopped).toBe(true);
    expect(seen.late).toEqual([]);
    expect(view).toEqual({ status: "refused", build: null, reason: "authority_lost", path: null });
    expect(await readdir(f.stable)).not.toContain("manifest.json");
    // The next start recovers what this one left, and publishes.
    expect(await start(f)).toEqual({ status: "verified", build: f.build, reason: null, path: f.stable });
  });

  it("keeps the previous pointer byte for byte when the console stops before the next build is promoted", async () => {
    const f = await fixture();
    expect(await start(f)).toMatchObject({ status: "verified", build: f.build });
    const before = await readFile(pointerOf(f));
    const next = variant("b");
    arm(readingStagedPointer);
    expect(await start(f, next)).toEqual({ status: "refused", build: null, reason: "authority_lost", path: null });
    const seen = disarm();
    expect(seen.stopped).toBe(true);
    expect(seen.late).toEqual([]);
    expect((await readFile(pointerOf(f))).equals(before)).toBe(true);
    expect(await start(f, next)).toMatchObject({ status: "verified", build: next.build });
  });

  it("says uncertain, never verified, when the pointer's rename was handed to the OS before the console stopped", async () => {
    const f = await fixture();
    arm((call) => call.name === "rename" && call.to === pointerOf(f));
    const view = await start(f);
    const seen = disarm();
    expect(seen.stopped).toBe(true);
    expect(seen.late).toEqual([]);
    expect(view).toEqual({ status: "uncertain", build: null, reason: null, path: null });
    // The rename itself could not be called back: the folder names the build, and the next start reads it back.
    expect(JSON.parse(await readFile(pointerOf(f), "utf8")).background.service_worker).toBe(`b/${f.build}/background.js`);
    expect(await start(f)).toEqual({ status: "verified", build: f.build, reason: null, path: f.stable });
  });

  /** Each starts a console against a prepared folder; `target` is the build that start publishes. */
  const scenarios: ReadonlyArray<readonly [string, () => Promise<{ readonly f: Fixture; readonly target: Variant }>]> = [
    ["a first publication", async () => {
      const f = await fixture();
      return { f, target: f };
    }],
    ["a new build over a published one", async () => {
      const f = await fixture();
      await start(f);
      return { f, target: variant("b") };
    }],
    ["the same build again", async () => {
      const f = await fixture();
      await start(f);
      return { f, target: f };
    }],
    ["the recovery of a pointer change a stopped console left", async () => {
      const f = await fixture();
      await start(f);
      const target = variant("b");
      arm(readingStagedPointer);
      await start(f, target);
      disarm();
      return { f, target };
    }],
    ["the recovery of a staged build a stopped console left", async () => {
      const f = await fixture();
      arm(readingStagedBuild);
      await start(f);
      disarm();
      return { f, target: f };
    }],
  ];

  it.each(scenarios)("claims no success when the console stops during the last check of %s", async (_name, prepare) => {
    const control = await prepare();
    arm(0);
    expect(await start(control.f, control.target)).toMatchObject({ status: "verified", build: control.target.build });
    const total = disarm().calls;
    const { f, target } = await prepare();
    arm(total);
    const view = await start(f, target);
    const seen = disarm();
    expect(seen.stopped).toBe(true);
    expect(view.status).not.toBe("verified");
    expect(view).toEqual(seen.changes.some(promotes(f))
      ? { status: "uncertain", build: null, reason: null, path: null }
      : { status: "refused", build: null, reason: "authority_lost", path: null });
  });

  /**
   * Where to stop the console: during the call right before each kind of
   * change (the last moment a change could still slip through after its
   * checks: each must be preceded by the console's word with nothing awaited
   * in between), and during the very last call. A kind is the call and its
   * paths with tokens and builds left out, so a change repeated by the same
   * code (each record update) is stopped before once. `EVERY_CALL` stops
   * during each call in turn instead (slow: minutes).
   */
  const EVERY_CALL = false;
  const kind = (change: { readonly name: string; readonly path: string; readonly to: string }): string =>
    [change.name, change.path, change.to].join(" ").replace(/[0-9a-f]{32,64}/gu, "#");
  function stopsFor(total: number, changes: ReadonlyArray<{ readonly name: string; readonly path: string; readonly to: string; readonly at: number }>): number[] {
    if (EVERY_CALL) return Array.from({ length: total }, (_, index) => index + 1);
    const first = new Map<string, number>();
    for (const change of changes) if (!first.has(kind(change))) first.set(kind(change), change.at);
    return [...new Set([...[...first.values()].map((at) => at - 1).filter((at) => at > 0), total])].sort((left, right) => left - right);
  }

  it.each(scenarios)("hands nothing to the OS once the console stopped, wherever it stops during %s, and the next start recovers", async (name, prepare) => {
    const control = await prepare();
    arm(0);
    expect(await start(control.f, control.target)).toMatchObject({ status: "verified", build: control.target.build });
    const { calls: total, changes } = disarm();
    expect(total).toBeGreaterThan(20);
    for (const at of stopsFor(total, changes)) {
      const { f, target } = await prepare();
      const before = await readFile(pointerOf(f)).catch(() => undefined);
      arm(at);
      const view = await start(f, target);
      const seen = disarm();
      const where = `${name}: the console stopped during call ${String(at)} of ${String(total)}`;
      expect(seen.stopped, where).toBe(true);
      expect(seen.late, where).toEqual([]);
      if (seen.changes.some(promotes(f))) {
        expect(view, where).toEqual({ status: "uncertain", build: null, reason: null, path: null });
      } else {
        expect(view, where).toEqual({ status: "refused", build: null, reason: "authority_lost", path: null });
        expect(await readFile(pointerOf(f)).catch(() => undefined), where).toEqual(before);
      }
      expect(await start(f, target), where).toMatchObject({ status: "verified", build: target.build });
    }
  }, 300_000);

  it("waits for nothing between the console's word and the change, even when the console stops between two turns of the event loop", async () => {
    const control = await fixture();
    arm(0);
    await start(control);
    const { calls: total, changes } = disarm();
    for (const at of stopsFor(total, changes)) {
      const f = await fixture();
      arm(at, true);
      const view = await start(f);
      // A stop still on its way lands before anything is checked.
      await new Promise((resolve) => setImmediate(resolve));
      const seen = disarm();
      const where = `the console stopped right after call ${String(at)} of ${String(total)}`;
      expect(seen.late, where).toEqual([]);
      if (view.status !== "verified") expect(view.status, where).toBe(seen.changes.some(promotes(f)) ? "uncertain" : "refused");
    }
  }, 120_000);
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
    // The console's liveness: held while it serves, not once it stops; its stop signal fires only then.
    expect(h.console()?.held()).toBe(true);
    expect(h.console()?.signal.aborted).toBe(false);
    await s.handle.stop();
    expect(h.console()?.held()).toBe(false);
    expect(h.console()?.signal.aborted).toBe(true);
  });

  it("tells a host that is still waiting that the console stops the moment it starts stopping", async () => {
    const f = await fixture();
    let given: WebStableExtensionConsole | undefined;
    let ended: string | undefined;
    // A host that waits for something only the console's stop can end (as the managed host waits out a lifecycle command).
    const waiting: WebStableExtensionHost = {
      prepare: async (console) => {
        given = console;
        await new Promise<void>((resolve) => {
          if (console.signal.aborted) resolve();
          console.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        ended = console.held() ? "held" : "stopping";
        return { ok: false, reason: "lease_not_held" };
      },
    };
    const s = await serve(f, waiting);
    for (let attempt = 0; attempt < 200 && given === undefined; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(given?.signal.aborted).toBe(false);
    const started = Date.now();
    await s.handle.stop();
    // Stop never waits out the host: the wait ended at once, well inside the drain's bound.
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(ended).toBe("stopping");
    expect(await readdir(f.home)).toEqual([]);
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
    expect(warn).toHaveBeenCalledWith(REFUSED, { reason: "authority_lost" });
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
