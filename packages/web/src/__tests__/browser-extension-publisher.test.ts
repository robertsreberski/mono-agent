import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, cp, link, lstat, mkdir, readdir, readFile, rename, rm, symlink, truncate, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { buildExtension } from "../../extension/build.mjs";
import * as identity from "../browser-extension-build.js";
import { EXTENSION_BUILD_PLACEHOLDER, extensionBuildRecord, stampExtensionBuild } from "../browser-extension-build.js";
import { CHROME_EXTENSION_MANIFEST_KEY } from "../browser-extension.js";
import {
  PUBLICATION_LOCK_SQL, publishStableExtension, stableRootManifest, STABLE_EXTENSION_MAX_BUILDS,
  type ExtensionPublicationAuthority, type PublicationStep, type PublishStableExtensionOptions,
} from "../browser-extension-publisher.js";
import { temporaryRoot } from "./helpers.js";

/**
 * The private publisher of the stable Chrome folder, in disposable fixture
 * homes only (never the account home): every path is under a temporary root
 * this file creates and removes. Builds are fictional and tiny except where a
 * test needs the real one or the byte bound.
 */

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

interface Fixture {
  readonly base: string;
  readonly home: string;
  readonly stable: string;
  readonly state: string;
  readonly authority: ExtensionPublicationAuthority & { valid: boolean; confirmations: number };
  /** Write a fictional flat build; returns its directory and fingerprint. */
  build(variant: string, options?: { manifest?: Record<string, unknown>; filler?: number }): Promise<{ readonly dir: string; readonly build: string }>;
  publish(dir: string, extra?: Partial<PublishStableExtensionOptions>): ReturnType<typeof publishStableExtension>;
}

async function fixture(): Promise<Fixture> {
  const base = await temporaryRoot("mono-agent-publisher-");
  roots.push(base);
  const home = join(base, "home");
  await mkdir(home, { mode: 0o700 });
  const stable = join(home, ".mono-agent", "extensions", "chrome");
  const state = join(home, ".mono-agent", "extensions", ".chrome-publication");
  const authority = {
    home, valid: true, confirmations: 0,
    async confirm() {
      authority.confirmations += 1;
      if (!authority.valid) throw new Error("authority lost");
    },
    live: () => true,
  };
  let sources = 0;
  return {
    base, home, stable, state, authority,
    async build(variant, options = {}) {
      const dir = join(base, `source-${String(++sources)}`);
      await mkdir(dir);
      const files = [
        { name: "manifest.json", data: Buffer.from(JSON.stringify(options.manifest ?? manifest(), null, 2)) },
        { name: "background.js", data: Buffer.from(`const build = "${EXTENSION_BUILD_PLACEHOLDER}"; // ${variant}\n`) },
        { name: "content.js", data: Buffer.from(`// Example content script ${variant}\n`) },
        { name: "sidepanel.html", data: Buffer.from("<!doctype html><title>Example</title>\n") },
        { name: "options.html", data: Buffer.from("<!doctype html><title>Options</title>\n") },
        { name: "icon-16.png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
        ...(options.filler === undefined ? [] : [{ name: "filler.bin", data: Buffer.alloc(options.filler, variant.length) }]),
        { name: "build.json", data: Buffer.from(extensionBuildRecord(EXTENSION_BUILD_PLACEHOLDER, { "background.js": 1, "build.json": 1 })) },
      ];
      const stamped = stampExtensionBuild(files);
      for (const file of stamped.files) await writeFile(join(dir, file.name), file.data);
      return { dir, build: stamped.build };
    },
    // An authority a test supplies without `live` stays live: what it tests is its `confirm`.
    publish: (dir, extra = {}) => publishStableExtension({ source: dir, ...extra, authority: alive(extra.authority ?? authority) }),
  };
}

function alive(authority: Omit<ExtensionPublicationAuthority, "live"> & Partial<Pick<ExtensionPublicationAuthority, "live">>): ExtensionPublicationAuthority {
  return typeof authority.live === "function" ? authority as ExtensionPublicationAuthority : { home: authority.home, confirm: () => authority.confirm(), live: () => true };
}

function manifest(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    manifest_version: 3, name: "Example extension", version: "1.0.0", key: CHROME_EXTENSION_MANIFEST_KEY,
    permissions: ["storage"], host_permissions: ["<all_urls>"],
    background: { service_worker: "background.js", type: "module" },
    side_panel: { default_path: "sidepanel.html" },
    options_ui: { page: "options.html", open_in_tab: true },
    action: { default_title: "Open", default_icon: { 16: "icon-16.png" } },
    icons: { 16: "icon-16.png" },
    content_scripts: [{ matches: ["https://*/*"], js: ["content.js"], run_at: "document_idle", all_frames: false }],
    ...extra,
  };
}

const sha = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

/** Every entry under a directory, never following a link: path → kind and content hash. */
async function tree(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (path: string, prefix: string): Promise<void> => {
    for (const name of (await readdir(path)).sort()) {
      const full = join(path, name);
      const info = await lstat(full);
      const key = `${prefix}${name}`;
      if (info.isSymbolicLink()) out[key] = "link";
      else if (info.isDirectory()) {
        out[key] = "dir";
        await walk(full, `${key}/`);
      } else out[key] = sha(await readFile(full));
    }
  };
  await walk(dir, "");
  return out;
}

async function filesOf(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of (await readdir(dir)).sort()) out[name] = sha(await readFile(join(dir, name)));
  return out;
}

const pointerFor = async (dir: string, build: string): Promise<Buffer> =>
  stableRootManifest(await readFile(join(dir, "manifest.json")), build, new Set(await readdir(dir)));
const record = async (state: string) => JSON.parse(await readFile(join(state, "record.json"), "utf8")) as Record<string, any>;
const mode = async (path: string): Promise<number> => (await lstat(path)).mode & 0o777;
const exists = async (path: string): Promise<boolean> => await lstat(path).then(() => true, () => false);

// Keep the original allocated outside the managed tree: unlink/create can
// immediately reuse both an inode and its birth time on Linux.
async function replace(path: string, f: Fixture, create: (original: string) => Promise<void>): Promise<void> {
  const original = join(f.base, "original");
  await rename(path, original);
  await create(original);
  const old = await lstat(original, { bigint: true });
  const replacement = await lstat(path, { bigint: true });
  expect([replacement.dev, replacement.ino]).not.toEqual([old.dev, old.ino]);
}

const replaceWithSameBytes = async (path: string, f: Fixture): Promise<void> =>
  replace(path, f, async original => writeFile(path, await readFile(original), { mode: 0o600, flag: "wx" }));

describe("publishing a build into the stable folder", () => {
  it("copies the build byte for byte into b/<build>/, points manifest.json at it, and changes nothing when it is current", async () => {
    const f = await fixture();
    const a = await f.build("a");
    expect(await f.publish(a.dir)).toEqual({ status: "published", build: a.build, staged: true });
    expect(await filesOf(join(f.stable, "b", a.build))).toEqual(await filesOf(a.dir));
    const pointer = await readFile(join(f.stable, "manifest.json"));
    expect(pointer.equals(await pointerFor(a.dir, a.build))).toBe(true);
    expect(JSON.parse(pointer.toString())).toMatchObject({
      background: { service_worker: `b/${a.build}/background.js`, type: "module" },
      side_panel: { default_path: `b/${a.build}/sidepanel.html` },
      content_scripts: [{ js: [`b/${a.build}/content.js`] }],
    });
    expect(await readdir(f.stable)).toEqual(["b", "manifest.json"]);
    expect(await readdir(join(f.stable, "b"))).toEqual([a.build]);
    expect(await mode(f.stable)).toBe(0o700);
    expect(await mode(f.state)).toBe(0o700);
    expect(await mode(join(f.state, "record.json"))).toBe(0o600);
    expect(await record(f.state)).toMatchObject({ pointer: { build: a.build }, pending: null, leftovers: [] });
    // Only the fixed folder and its private state, nothing else under the home.
    expect(Object.keys(await tree(f.home)).filter((path) => !path.startsWith(".mono-agent/extensions/"))).toEqual([".mono-agent", ".mono-agent/extensions"]);

    const before = await tree(f.home);
    const modified = (await lstat(join(f.stable, "manifest.json"))).mtimeMs;
    expect(await f.publish(a.dir)).toEqual({ status: "current", build: a.build });
    expect(await tree(f.home)).toEqual(before);
    expect((await lstat(join(f.stable, "manifest.json"))).mtimeMs).toBe(modified);
  });

  it("points at a newer build and back again (a rollback) without copying or deleting either", async () => {
    const f = await fixture();
    const a = await f.build("a");
    const b = await f.build("b");
    await f.publish(a.dir);
    const copyOfA = await tree(join(f.stable, "b", a.build));
    expect(await f.publish(b.dir)).toEqual({ status: "published", build: b.build, staged: true });
    expect((await readFile(join(f.stable, "manifest.json"))).equals(await pointerFor(b.dir, b.build))).toBe(true);
    expect(await f.publish(a.dir)).toEqual({ status: "published", build: a.build, staged: false });
    expect((await readFile(join(f.stable, "manifest.json"))).equals(await pointerFor(a.dir, a.build))).toBe(true);
    expect((await readdir(join(f.stable, "b"))).sort()).toEqual([a.build, b.build].sort());
    expect(await tree(join(f.stable, "b", a.build))).toEqual(copyOfA);
  });

  it("publishes the real extension build, with every path of its manifest inside b/<build>/", async () => {
    const f = await fixture();
    const dist = join(f.base, "dist");
    await buildExtension({ manifestKey: CHROME_EXTENSION_MANIFEST_KEY, version: "0.30.1", outDir: dist, identity });
    const built = JSON.parse(await readFile(join(dist, "build.json"), "utf8")) as { build: string };
    expect(await f.publish(dist)).toEqual({ status: "published", build: built.build, staged: true });
    const root = JSON.parse(await readFile(join(f.stable, "manifest.json"), "utf8")) as Record<string, any>;
    const flat = JSON.parse(await readFile(join(dist, "manifest.json"), "utf8")) as Record<string, any>;
    const prefix = `b/${built.build}/`;
    expect(root.background.service_worker).toBe(`${prefix}${String(flat.background.service_worker)}`);
    expect(root.side_panel.default_path).toBe(`${prefix}${String(flat.side_panel.default_path)}`);
    expect(root.options_ui.page).toBe(`${prefix}${String(flat.options_ui.page)}`);
    expect(Object.values(root.icons)).toEqual(Object.values(flat.icons).map((path) => `${prefix}${String(path)}`));
    expect(root.content_scripts[0].js).toEqual(flat.content_scripts[0].js.map((path: string) => `${prefix}${path}`));
    expect({ ...root, background: undefined, side_panel: undefined, options_ui: undefined, icons: undefined, action: undefined, content_scripts: undefined })
      .toEqual({ ...flat, background: undefined, side_panel: undefined, options_ui: undefined, icons: undefined, action: undefined, content_scripts: undefined });
    // Every file the root manifest names exists in the published build.
    for (const path of [root.background.service_worker, root.side_panel.default_path, root.options_ui.page, ...Object.values(root.icons), ...root.content_scripts[0].js]) {
      expect(await exists(join(f.stable, String(path)))).toBe(true);
    }
  });
});

describe("a build handed over as verified files", () => {
  const filesOfDir = async (dir: string): Promise<Map<string, Buffer>> =>
    new Map(await Promise.all((await readdir(dir)).map(async (name) => [name, await readFile(join(dir, name))] as const)));

  it("publishes exactly what the directory would, from a copy the caller can no longer change", async () => {
    const f = await fixture();
    const a = await f.build("a");
    const files = await filesOfDir(a.dir);
    const outcome = await publishStableExtension({ source: { files }, authority: f.authority, interrupt: (step) => {
      // The caller's buffers change mid-publication: never what is written.
      if (step === "staging-recorded") for (const data of files.values()) data.fill(0x58);
    } });
    expect(outcome).toEqual({ status: "published", build: a.build, staged: true });
    expect(await filesOf(join(f.stable, "b", a.build))).toEqual(await filesOf(a.dir));
    expect((await readFile(join(f.stable, "manifest.json"))).equals(await pointerFor(a.dir, a.build))).toBe(true);
  });

  it.each([
    ["a name that is not a flat file name", async (files: Map<string, Buffer>) => { files.set("../escape.js", Buffer.from("x")); }],
    ["a build that does not verify", async (files: Map<string, Buffer>) => { files.set("content.js", Buffer.from("// changed\n")); }],
    ["more files than a build may have", async (files: Map<string, Buffer>) => {
      for (let index = 0; index < 64; index += 1) files.set(`extra-${String(index)}.js`, Buffer.from("x"));
    }],
  ])("refuses %s before writing anything", async (_label, change) => {
    const f = await fixture();
    const a = await f.build("a");
    const files = await filesOfDir(a.dir);
    await change(files);
    expect(await publishStableExtension({ source: { files }, authority: f.authority })).toEqual({ status: "refused", reason: "invalid_source" });
    expect(await readdir(f.home)).toEqual([]);
  });
});

describe("the root manifest", () => {
  it("is deterministic and refuses manifest keys it does not know or files the build does not have", async () => {
    const f = await fixture();
    const a = await f.build("a");
    expect((await pointerFor(a.dir, a.build)).equals(await pointerFor(a.dir, a.build))).toBe(true);
    const names = new Set(await readdir(a.dir));
    const flat = (extra: Record<string, unknown>) => Buffer.from(JSON.stringify(manifest(extra)));
    for (const extra of [
      { web_accessible_resources: [{ resources: ["content.js"], matches: ["<all_urls>"] }] },
      { side_panel: { default_path: "missing.html" } },
      { side_panel: { default_path: "../sidepanel.html" } },
      { background: { service_worker: "background.js", scripts: ["content.js"] } },
      { content_scripts: [{ matches: ["https://*/*"], js: ["content.js"], world: "MAIN" }] },
      // Another extension's key: not the pinned id.
      { key: Buffer.from("fictional other extension").toString("base64") },
    ]) {
      expect(() => stableRootManifest(flat(extra), a.build, names), JSON.stringify(extra)).toThrow("unsupported_manifest");
    }
    const unknown = await f.build("unknown", { manifest: manifest({ web_accessible_resources: [{ resources: ["content.js"], matches: ["<all_urls>"] }] }) });
    expect(await f.publish(unknown.dir)).toEqual({ status: "refused", reason: "unsupported_manifest" });
    expect(await exists(join(f.home, ".mono-agent"))).toBe(false);
  });

  it("refuses a source that does not verify or holds a link, before writing anything", async () => {
    const f = await fixture();
    const tampered = await f.build("tampered");
    await writeFile(join(tampered.dir, "content.js"), "// changed after the build\n");
    expect(await f.publish(tampered.dir)).toEqual({ status: "refused", reason: "invalid_source" });
    const linked = await f.build("linked");
    await rm(join(linked.dir, "content.js"));
    await writeFile(join(f.base, "elsewhere.js"), "// Example content script linked\n");
    await symlink(join(f.base, "elsewhere.js"), join(linked.dir, "content.js"));
    expect(await f.publish(linked.dir)).toEqual({ status: "refused", reason: "invalid_source" });
    expect(await exists(join(f.home, ".mono-agent"))).toBe(false);
  });
});

describe("the publication authority", () => {
  it("writes nothing without it", async () => {
    const f = await fixture();
    const a = await f.build("a");
    f.authority.valid = false;
    expect(await f.publish(a.dir)).toEqual({ status: "refused", reason: "authority_lost" });
    expect(await readdir(f.home)).toEqual([]);
  });

  it.each([
    ["false", () => false],
    ["something other than true", () => 1 as unknown as boolean],
    ["a throw", () => { throw new Error("stopped"); }],
  ])("writes nothing when its last word before a change is %s, even though it confirms", async (_label, live) => {
    const f = await fixture();
    const a = await f.build("a");
    let confirmations = 0;
    const authority = { home: f.home, async confirm() { confirmations += 1; }, live };
    expect(await publishStableExtension({ source: a.dir, authority })).toEqual({ status: "refused", reason: "authority_lost" });
    expect(confirmations).toBeGreaterThanOrEqual(1);
    expect(await readdir(f.home)).toEqual([]);
  });

  it("takes no lock and reads no state when its last word is false, even where nothing is left to create", async () => {
    const f = await fixture();
    const a = await f.build("a");
    await f.publish(a.dir);
    let confirmations = 0;
    const authority = { home: f.home, async confirm() { confirmations += 1; }, live: () => false };
    expect(await publishStableExtension({ source: a.dir, authority })).toEqual({ status: "refused", reason: "authority_lost" });
    // Only the answer on entry: it stopped right before opening the lock (SQLite may change a journal it finds there).
    expect(confirmations).toBe(1);
  });

  it("says uncertain, not published, once its last word turns false after the pointer's rename was handed over", async () => {
    const f = await fixture();
    const a = await f.build("a");
    let live = true;
    const authority = { home: f.home, async confirm() { /* answers */ }, live: () => live };
    const outcome = await publishStableExtension({ source: a.dir, authority, interrupt: (step) => { if (step === "pointer-renamed") live = false; } });
    expect(outcome).toEqual({ status: "uncertain", build: a.build });
    // The rename held; the next publication reads it back.
    live = true;
    expect(await publishStableExtension({ source: a.dir, authority })).toEqual({ status: "current", build: a.build });
  });

  it("says no current build once its last word turns false during the last answer, after which it only reads back", async () => {
    const f = await fixture();
    const a = await f.build("a");
    await f.publish(a.dir);
    let answers = 0;
    let live = true;
    const authority = { home: f.home, async confirm() { answers += 1; }, live: () => live };
    expect(await publishStableExtension({ source: a.dir, authority })).toEqual({ status: "current", build: a.build });
    const last = answers;
    answers = 0;
    const stopping = { home: f.home, async confirm() { answers += 1; if (answers === last) live = false; }, live: () => live };
    expect(await publishStableExtension({ source: a.dir, authority: stopping })).toEqual({ status: "refused", reason: "authority_lost" });
    expect(answers).toBe(last);
  });

  it.each(["staging-written", "pointer-written"] as const)("stops before the next change when it is lost at %s, and the next publication recovers", async (at) => {
    const f = await fixture();
    const a = await f.build("a");
    const b = await f.build("b");
    await f.publish(a.dir);
    const pointerA = await readFile(join(f.stable, "manifest.json"));
    const outcome = await f.publish(b.dir, { interrupt: (step) => { if (step === at) f.authority.valid = false; } });
    expect(outcome).toEqual({ status: "refused", reason: "authority_lost" });
    expect((await readFile(join(f.stable, "manifest.json"))).equals(pointerA)).toBe(true);
    if (at === "staging-written") expect(await exists(join(f.stable, "b", b.build))).toBe(false);
    f.authority.valid = true;
    expect(await f.publish(b.dir)).toMatchObject({ status: "published", build: b.build });
    expect(await readdir(f.stable)).toEqual(["b", "manifest.json"]);
    expect((await readdir(join(f.stable, "b"))).sort()).toEqual([a.build, b.build].sort());
    expect(await record(f.state)).toMatchObject({ pending: null, leftovers: [] });
  });
});

describe("interrupted publications", () => {
  const steps: PublicationStep[] = ["staging-recorded", "staging-file", "staging-written", "build-renamed", "pointer-recorded", "pointer-written", "pointer-renamed"];

  it.each(steps)("leaves the previous or the new pointer, never a partial build, when stopped at %s, and the next publication finishes cleanly", async (at) => {
    const f = await fixture();
    const a = await f.build("a");
    const b = await f.build("b");
    await f.publish(a.dir);
    const copyOfA = await tree(join(f.stable, "b", a.build));
    const pointerA = await pointerFor(a.dir, a.build);
    const pointerB = await pointerFor(b.dir, b.build);
    const outcome = await f.publish(b.dir, { interrupt: (step) => { if (step === at) throw new Error(`stopped at ${step}`); } });
    const pointer = await readFile(join(f.stable, "manifest.json"));
    if (at === "pointer-renamed") {
      expect(outcome).toEqual({ status: "uncertain", build: b.build });
      expect(pointer.equals(pointerB)).toBe(true);
    } else {
      expect(outcome).toEqual({ status: "refused", reason: "io_error" });
      expect(pointer.equals(pointerA)).toBe(true);
    }
    // Whatever the pointer names is complete.
    expect(await tree(join(f.stable, "b", a.build))).toEqual(copyOfA);

    const again = await f.publish(b.dir);
    expect(again).toEqual(at === "pointer-renamed" ? { status: "current", build: b.build } : expect.objectContaining({ status: "published", build: b.build }));
    expect((await readFile(join(f.stable, "manifest.json"))).equals(pointerB)).toBe(true);
    expect(await readdir(f.stable)).toEqual(["b", "manifest.json"]);
    expect((await readdir(join(f.stable, "b"))).filter((name) => at !== "staging-file" || !name.startsWith(".staging-")).sort()).toEqual([a.build, b.build].sort());
    expect(await filesOf(join(f.stable, "b", b.build))).toEqual(await filesOf(b.dir));
    expect(await tree(join(f.stable, "b", a.build))).toEqual(copyOfA);
    // Mid-copy, which files are its own is not recorded yet: that staging stays, counted, never deleted.
    const leftovers = at === "staging-file" ? [{ name: expect.stringMatching(/^\.staging-/u), bytes: expect.any(Number) }] : [];
    expect(await record(f.state)).toMatchObject({ pointer: { build: b.build }, pending: null, leftovers });
  });

  it.each([
    ["half written (a prefix of its bytes is no proof it is unchanged)", async (path: string) => { await truncate(path, 10); }],
    ["changed", async (path: string) => { await writeFile(path, "// not what was written\n"); }],
    ["replaced by another file with the same bytes", replaceWithSameBytes],
  ])("leaves an interrupted staging with a file %s where it is, counts it, and publishes anyway", async (_label, change) => {
    const f = await fixture();
    const a = await f.build("a");
    await f.publish(a.dir, { interrupt: (step) => { if (step === "staging-written") throw new Error("stopped"); } });
    const staging = ((await record(f.state)).pending as { staging: string }).staging;
    await change(join(f.stable, "b", staging, "background.js"), f);
    const before = await tree(join(f.stable, "b", staging));
    expect(await f.publish(a.dir)).toEqual({ status: "published", build: a.build, staged: true });
    expect(await tree(join(f.stable, "b", staging))).toEqual(before);
    expect((await record(f.state)).leftovers).toEqual([{ name: staging, bytes: expect.any(Number) }]);
  });

  it("stops, keeping what it knows, when the pointer of an interrupted change was replaced by someone else", async () => {
    const f = await fixture();
    const a = await f.build("a");
    const b = await f.build("b");
    await f.publish(a.dir);
    await f.publish(b.dir, { interrupt: (step) => { if (step === "pointer-written") throw new Error("stopped"); } });
    await writeFile(join(f.stable, "manifest.json"), "{\"edited\":true}\n");
    expect(await f.publish(b.dir)).toEqual({ status: "refused", reason: "pointer_modified" });
    expect(await readFile(join(f.stable, "manifest.json"), "utf8")).toBe("{\"edited\":true}\n");
    expect((await record(f.state)).pending).toMatchObject({ op: "pointer", build: b.build });
    expect((await readdir(join(f.stable, "b"))).sort()).toEqual([a.build, b.build].sort());
  });

  it("leaves record updates a crash interrupted where they are, and stops before there are too many", async () => {
    const f = await fixture();
    const a = await f.build("a");
    await f.publish(a.dir);
    const temps = Array.from({ length: 8 }, (_, index) => join(f.state, `record.json.${index.toString(16).padStart(32, "0")}.tmp`));
    for (const temp of temps) await writeFile(temp, "{\"schema\":1,", { mode: 0o600 });
    const b = await f.build("b");
    expect(await f.publish(b.dir)).toMatchObject({ status: "published", build: b.build });
    for (const temp of temps) expect(await readFile(temp, "utf8")).toBe("{\"schema\":1,");
    await writeFile(join(f.state, `record.json.${"f".repeat(32)}.tmp`), "{", { mode: 0o600 });
    const before = await tree(f.home);
    expect(await f.publish(a.dir)).toEqual({ status: "refused", reason: "retention_full" });
    expect(await tree(f.home)).toEqual(before);
  });

  it("lets one publication at a time change the folder; another waits its turn as busy", async () => {
    const f = await fixture();
    const a = await f.build("a");
    const b = await f.build("b");
    let reached!: () => void;
    let resume!: () => void;
    const atGate = new Promise<void>((resolve) => { reached = resolve; });
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const first = f.publish(a.dir, { interrupt: async (step) => { if (step === "staging-written") { reached(); await gate; } } });
    await atGate;
    expect(await f.publish(b.dir)).toEqual({ status: "refused", reason: "busy" });
    resume();
    expect(await first).toEqual({ status: "published", build: a.build, staged: true });
    expect(await f.publish(b.dir)).toEqual({ status: "published", build: b.build, staged: true });
  });
});

describe("what is not this publisher's", () => {
  it("adopts an empty folder (with the OS's own metadata file) and never touches that file", async () => {
    const f = await fixture();
    await mkdir(f.stable, { recursive: true, mode: 0o700 });
    await writeFile(join(f.stable, ".DS_Store"), "fictional finder metadata");
    const a = await f.build("a");
    expect(await f.publish(a.dir)).toMatchObject({ status: "published" });
    expect(await readFile(join(f.stable, ".DS_Store"), "utf8")).toBe("fictional finder metadata");
  });

  it("refuses a folder that already holds an extension it did not write, and changes nothing in it", async () => {
    const f = await fixture();
    const a = await f.build("a");
    // A copy made by hand before publication existed.
    await mkdir(join(f.home, ".mono-agent", "extensions"), { recursive: true });
    await mkdir(f.stable, { mode: 0o700 });
    for (const name of await readdir(a.dir)) await writeFile(join(f.stable, name), await readFile(join(a.dir, name)));
    const before = await tree(f.stable);
    expect(await f.publish(a.dir)).toEqual({ status: "refused", reason: "foreign_root" });
    expect(await tree(f.stable)).toEqual(before);
  });

  it.each([
    ["a build directory it did not record, even with the same bytes", async (f: Fixture, b: { dir: string; build: string }) => {
      await mkdir(join(f.stable, "b", b.build));
      for (const name of await readdir(b.dir)) await writeFile(join(f.stable, "b", b.build, name), await readFile(join(b.dir, name)));
    }],
    ["another entry in b/", async (f: Fixture) => { await writeFile(join(f.stable, "b", "notes.txt"), "the user's notes"); }],
    ["another entry in the folder", async (f: Fixture) => { await writeFile(join(f.stable, "notes.txt"), "the user's notes"); }],
    ["another entry in its private state", async (f: Fixture) => { await writeFile(join(f.state, "record.json.next"), "fictional marker", { mode: 0o600 }); }],
  ])("stops at %s and leaves everything as it is", async (_label, add) => {
    const f = await fixture();
    const a = await f.build("a");
    const b = await f.build("b");
    await f.publish(a.dir);
    await add(f, b);
    const before = await tree(f.home);
    expect((await f.publish(b.dir) as { reason?: string }).reason).toBe("foreign_entry");
    expect(await tree(f.home)).toEqual(before);
  });
});

describe("drift", () => {
  it("refuses to point at a recorded build that changed, and never repairs or removes it", async () => {
    const f = await fixture();
    const a = await f.build("a");
    const b = await f.build("b");
    await f.publish(a.dir);
    await f.publish(b.dir);
    await writeFile(join(f.stable, "b", a.build, "content.js"), "// edited in place\n");
    await writeFile(join(f.stable, "b", a.build, "extra.js"), "// added\n");
    const before = await tree(f.stable);
    expect(await f.publish(a.dir)).toEqual({ status: "refused", reason: "build_modified" });
    expect(await tree(f.stable)).toEqual(before);
  });

  it("refuses to replace a manifest.json it did not write last", async () => {
    const f = await fixture();
    const a = await f.build("a");
    const b = await f.build("b");
    await f.publish(a.dir);
    await writeFile(join(f.stable, "manifest.json"), "{\"edited\":true}\n");
    const before = await tree(f.stable);
    expect(await f.publish(b.dir)).toEqual({ status: "refused", reason: "pointer_modified" });
    expect(await tree(f.stable)).toEqual(before);
  });

  it("copies a recorded build again when it is gone from the folder", async () => {
    const f = await fixture();
    const a = await f.build("a");
    const b = await f.build("b");
    await f.publish(a.dir);
    await f.publish(b.dir);
    await rm(join(f.stable, "b", a.build), { recursive: true });
    expect(await f.publish(a.dir)).toEqual({ status: "published", build: a.build, staged: true });
    expect(await filesOf(join(f.stable, "b", a.build))).toEqual(await filesOf(a.dir));
  });

  it("refuses a folder or b/ replaced since it recorded them", async () => {
    const f = await fixture();
    const a = await f.build("a");
    const b = await f.build("b");
    await f.publish(a.dir);
    await replace(f.stable, f, async () => mkdir(f.stable, { mode: 0o700 }));
    expect(await f.publish(b.dir)).toEqual({ status: "refused", reason: "root_replaced" });
    expect(await readdir(f.stable)).toEqual([]);
  });

  it("neither recreates nor adopts a recorded folder that is gone, and says so", async () => {
    const f = await fixture();
    const a = await f.build("a");
    await f.publish(a.dir);
    await replace(f.stable, f, async () => {
      expect(await f.publish(a.dir)).toEqual({ status: "refused", reason: "root_missing" });
      expect(await exists(f.stable)).toBe(false);
      await mkdir(join(f.stable, "b"), { recursive: true, mode: 0o700 });
    });
    expect(await f.publish(a.dir)).toEqual({ status: "refused", reason: "root_replaced" });
  });

  it("refuses a pointer that is gone instead of writing a new one over the gap", async () => {
    const f = await fixture();
    const a = await f.build("a");
    const b = await f.build("b");
    await f.publish(a.dir);
    await rm(join(f.stable, "manifest.json"));
    expect(await f.publish(b.dir)).toEqual({ status: "refused", reason: "pointer_missing" });
    expect(await readdir(f.stable)).toEqual(["b"]);
  });

  it("refuses a record it did not write, and changes nothing", async () => {
    const f = await fixture();
    const a = await f.build("a");
    const b = await f.build("b");
    await f.publish(a.dir);
    const valid = await readFile(join(f.state, "record.json"));
    for (const [content, recordMode] of [["{\"schema\":1}\n", 0o600], [valid.toString(), 0o644]] as const) {
      await writeFile(join(f.state, "record.json"), content);
      await chmod(join(f.state, "record.json"), recordMode);
      const before = await tree(f.stable);
      expect(await f.publish(b.dir)).toEqual({ status: "refused", reason: "record_invalid" });
      expect(await tree(f.stable)).toEqual(before);
    }
  });
});

describe("unsafe paths", () => {
  it("refuses a home that is not canonical or that others may write", async () => {
    const f = await fixture();
    const a = await f.build("a");
    const alias = join(f.base, "alias");
    await symlink(f.home, alias);
    expect(await publishStableExtension({ source: a.dir, authority: { ...f.authority, home: alias, confirm: f.authority.confirm } }))
      .toEqual({ status: "refused", reason: "unsafe_home" });
    expect(await publishStableExtension({ source: a.dir, authority: { home: "relative/home", confirm: f.authority.confirm, live: f.authority.live } }))
      .toEqual({ status: "refused", reason: "unsafe_home" });
    await chmod(f.home, 0o770);
    expect(await f.publish(a.dir)).toEqual({ status: "refused", reason: "unsafe_home" });
    await chmod(f.home, 0o700);
    expect(await readdir(f.home)).toEqual([]);
  });

  it.each([
    [".mono-agent", join(".mono-agent")],
    ["extensions", join(".mono-agent", "extensions")],
    ["the stable folder", join(".mono-agent", "extensions", "chrome")],
    ["the private state", join(".mono-agent", "extensions", ".chrome-publication")],
  ])("refuses %s as a link and writes nothing through it", async (_label, relative) => {
    const f = await fixture();
    const a = await f.build("a");
    const target = join(f.base, "elsewhere");
    await mkdir(target, { mode: 0o700 });
    const parts = relative.split("/");
    if (parts.length > 1) await mkdir(join(f.home, ...parts.slice(0, -1)), { recursive: true, mode: 0o700 });
    await symlink(target, join(f.home, relative));
    expect(await f.publish(a.dir)).toEqual({ status: "refused", reason: "unsafe_path" });
    expect(await readdir(target)).toEqual([]);
  });

  it("refuses group-writable directories it would write in", async () => {
    const f = await fixture();
    const a = await f.build("a");
    await mkdir(join(f.home, ".mono-agent"), { mode: 0o700 });
    await chmod(join(f.home, ".mono-agent"), 0o775);
    expect(await f.publish(a.dir)).toEqual({ status: "refused", reason: "unsafe_path" });
    expect(await readdir(join(f.home, ".mono-agent"))).toEqual([]);
  });
});

describe("its own private state", () => {
  it.each([
    ["a link to a file elsewhere", async (path: string, outside: string) => { await symlink(outside, path); }],
    ["someone's SQLite database", async (path: string) => {
      const database = new DatabaseSync(path);
      database.exec("CREATE TABLE notes (text TEXT); INSERT INTO notes VALUES ('fictional note');");
      database.close();
    }],
  ])("never locks or writes %s found where its lock belongs", async (_label, place) => {
    const f = await fixture();
    const a = await f.build("a");
    await mkdir(f.state, { recursive: true, mode: 0o700 });
    const outside = join(f.base, "outside.db");
    await writeFile(outside, "fictional bytes");
    await place(join(f.state, "lock.sqlite"), outside);
    const before = await tree(f.home);
    const outsideBefore = await readFile(outside);
    expect(await f.publish(a.dir)).toEqual({ status: "refused", reason: "foreign_entry" });
    expect(await tree(f.home)).toEqual(before);
    expect((await readFile(outside)).equals(outsideBefore)).toBe(true);
  });

  it("leaves a journal next to its lock alone instead of letting SQLite replay or remove it", async () => {
    const f = await fixture();
    const a = await f.build("a");
    await f.publish(a.dir);
    await writeFile(join(f.state, "lock.sqlite-journal"), "fictional journal bytes");
    const before = await tree(f.home);
    expect(await f.publish(a.dir)).toEqual({ status: "refused", reason: "foreign_entry" });
    expect(await tree(f.home)).toEqual(before);
  });

  it("never writes its lock: it stays an empty file with nothing beside it", async () => {
    const f = await fixture();
    const a = await f.build("a");
    const b = await f.build("b");
    await f.publish(a.dir);
    await f.publish(b.dir);
    expect((await lstat(join(f.state, "lock.sqlite"))).size).toBe(0);
    expect(await readdir(f.state)).toEqual(["lock.sqlite", "record.json"]);
  });

  it("stops, without overwriting it, when its record changes while it publishes", async () => {
    const f = await fixture();
    const a = await f.build("a");
    const b = await f.build("b");
    await f.publish(a.dir);
    const edited = "{\"fictional\":\"edit\"}\n";
    const outcome = await f.publish(b.dir, { interrupt: async (step) => {
      if (step === "staging-written") await writeFile(join(f.state, "record.json"), edited);
    } });
    expect(outcome).toEqual({ status: "refused", reason: "record_changed" });
    expect(await readFile(join(f.state, "record.json"), "utf8")).toBe(edited);
    expect((await readFile(join(f.stable, "manifest.json"))).equals(await pointerFor(a.dir, a.build))).toBe(true);
  });
});

describe("what it is about to rename", () => {
  const temp = async (f: Fixture): Promise<string> => join(f.stable, (await readdir(f.stable)).find((name) => name.startsWith("manifest.json.tmp-"))!);

  it.each([
    ["its bytes changed", async (path: string) => { await writeFile(path, "{\"fictional\":\"change\"}\n"); }],
    ["it was replaced by a link", async (path: string, f: Fixture) => {
      const bytes = await readFile(path);
      await writeFile(join(f.base, "elsewhere.json"), bytes);
      await unlink(path);
      await symlink(join(f.base, "elsewhere.json"), path);
    }],
    ["it gained a second link", async (path: string, f: Fixture) => { await link(path, join(f.base, "second-link.json")); }],
    ["it was replaced by a file with the same bytes", replaceWithSameBytes],
  ])("never renames a pointer temp after %s, and the next publication goes on without it", async (_label, change) => {
    const f = await fixture();
    const a = await f.build("a");
    const b = await f.build("b");
    await f.publish(a.dir);
    const pointerA = await readFile(join(f.stable, "manifest.json"));
    let changed = "";
    const outcome = await f.publish(b.dir, { interrupt: async (step) => {
      if (step !== "pointer-written") return;
      changed = await temp(f);
      await change(changed, f);
    } });
    expect(outcome).toEqual({ status: "refused", reason: "staging_mismatch" });
    expect((await readFile(join(f.stable, "manifest.json"))).equals(pointerA)).toBe(true);
    const left = await tree(f.stable);
    // The changed temp is not this publisher's any more: it stays, counted, and the next publication uses a new one.
    expect(await f.publish(b.dir)).toEqual({ status: "published", build: b.build, staged: false });
    expect((await readFile(join(f.stable, "manifest.json"))).equals(await pointerFor(b.dir, b.build))).toBe(true);
    expect((await tree(f.stable))[changed.split("/").at(-1)!]).toBe(left[changed.split("/").at(-1)!]);
    expect((await record(f.state)).leftovers).toEqual([{ name: changed.split("/").at(-1), bytes: expect.any(Number) }]);
  });

  it.each([
    ["a file changed", async (dir: string) => { await writeFile(join(dir, "content.js"), "// changed\n"); }],
    ["a file added", async (dir: string) => { await writeFile(join(dir, "extra.js"), "// added\n", { mode: 0o600 }); }],
    ["a file replaced by a link", async (dir: string, f: Fixture) => {
      await writeFile(join(f.base, "content.js"), await readFile(join(dir, "content.js")));
      await unlink(join(dir, "content.js"));
      await symlink(join(f.base, "content.js"), join(dir, "content.js"));
    }],
  ])("never renames a staged build after %s", async (_label, change) => {
    const f = await fixture();
    const a = await f.build("a");
    const b = await f.build("b");
    await f.publish(a.dir);
    const pointerA = await readFile(join(f.stable, "manifest.json"));
    const outcome = await f.publish(b.dir, { interrupt: async (step) => {
      if (step !== "staging-written") return;
      await change(join(f.stable, "b", ((await record(f.state)).pending as { staging: string }).staging), f);
    } });
    expect(outcome).toEqual({ status: "refused", reason: "staging_mismatch" });
    expect(await exists(join(f.stable, "b", b.build))).toBe(false);
    expect((await readFile(join(f.stable, "manifest.json"))).equals(pointerA)).toBe(true);
  });

  it("does not claim a publication it cannot read back", async () => {
    const f = await fixture();
    const a = await f.build("a");
    const b = await f.build("b");
    await f.publish(a.dir);
    const outcome = await f.publish(b.dir, { interrupt: async (step) => {
      if (step === "pointer-renamed") await writeFile(join(f.stable, "manifest.json"), "{\"fictional\":\"race\"}\n");
    } });
    expect(outcome).toEqual({ status: "uncertain", build: b.build });
    expect(await f.publish(b.dir)).toEqual({ status: "refused", reason: "pointer_modified" });
  });
});

describe("reused inode numbers", () => {
  // Model an earlier generation in the record rather than depending on a
  // particular allocator or clock. Only the recorded birth differs by 1 ns.
  const earlier = async (path: string, recorded: string): Promise<string> => {
    const { dev, ino, birthtimeNs } = await lstat(path, { bigint: true });
    expect(recorded).toBe(`${dev}:${ino}:${birthtimeNs}`);
    return `${dev}:${ino}:${birthtimeNs - 1n}`;
  };

  it.each([
    ["folder", "root_replaced"], ["pointer", "pointer_modified"], ["build file", "build_modified"],
  ] as const)("refuses a %s with the same device and inode but a different birth", async (item, reason) => {
    const f = await fixture();
    const a = await f.build("a");
    await f.publish(a.dir);
    const saved = await record(f.state);
    if (item === "folder") saved.tree.root = await earlier(f.stable, saved.tree.root);
    else if (item === "pointer") saved.pointer.identity = await earlier(join(f.stable, "manifest.json"), saved.pointer.identity);
    else {
      const files = saved.builds[a.build].inodes;
      files["content.js"] = await earlier(join(f.stable, "b", a.build, "content.js"), files["content.js"]);
    }
    await writeFile(join(f.state, "record.json"), `${JSON.stringify(saved, null, 2)}\n`);
    const before = await tree(f.home);
    expect(await f.publish(a.dir)).toEqual({ status: "refused", reason });
    expect(await tree(f.home)).toEqual(before);
  });

  it("refuses incomplete or unbounded identities before recovering anything", async () => {
    const f = await fixture();
    const a = await f.build("a");
    const b = await f.build("b");
    await f.publish(a.dir);
    await f.publish(b.dir, { interrupt: step => { if (step === "staging-written") throw new Error("stopped"); } });
    const saved = await record(f.state);
    for (const [object, key, invalid] of [
      [saved.tree, "root", "1:2"],
      [saved.pointer, "identity", "1:2:0"],
      [saved.builds[a.build].inodes, "content.js", "2"],
      [saved.pending.inodes, "content.js", `1:2:${"9".repeat(21)}`],
    ] as const) {
      const valid = object[key];
      object[key] = invalid;
      await writeFile(join(f.state, "record.json"), `${JSON.stringify(saved, null, 2)}\n`);
      object[key] = valid;
      const before = await tree(f.home);
      expect(await f.publish(b.dir)).toEqual({ status: "refused", reason: "record_invalid" });
      expect(await tree(f.home)).toEqual(before);
    }
  });

  it.each(["staging-written", "pointer-written"] as const)("keeps and counts a different generation during %s recovery", async at => {
    const f = await fixture();
    const a = await f.build("a");
    await f.publish(a.dir, { interrupt: step => { if (step === at) throw new Error("stopped"); } });
    const saved = await record(f.state);
    const pending = saved.pending;
    const stage = at === "staging-written";
    const name = stage ? pending.staging : pending.temp;
    const path = stage ? join(f.stable, "b", name, "content.js") : join(f.stable, name);
    if (stage) pending.inodes["content.js"] = await earlier(path, pending.inodes["content.js"]);
    else pending.identity = await earlier(path, pending.identity);
    await writeFile(join(f.state, "record.json"), `${JSON.stringify(saved, null, 2)}\n`);
    const before = await readFile(path);
    expect(await f.publish(a.dir)).toEqual({ status: "published", build: a.build, staged: stage });
    expect(await readFile(path)).toEqual(before);
    expect((await record(f.state)).leftovers).toEqual([{ name, bytes: expect.any(Number) }]);
  });
});

describe("a tree that is not the recorded one", () => {
  it.each([
    ["the folder", (f: Fixture) => f.stable],
    ["its private state", (f: Fixture) => f.state],
  ])("recovers nothing in a copy of %s made under another inode", async (_label, which) => {
    const f = await fixture();
    const a = await f.build("a");
    await f.publish(a.dir, { interrupt: (step) => { if (step === "staging-written") throw new Error("stopped"); } });
    const path = which(f);
    await rename(path, join(f.base, "original"));
    await cp(join(f.base, "original"), path, { recursive: true, preserveTimestamps: true });
    const before = await tree(f.home);
    expect(await f.publish(a.dir)).toEqual({ status: "refused", reason: "root_replaced" });
    expect(await tree(f.home)).toEqual(before);
  });
});

describe("the publication authority on an existing installation", () => {
  it("changes nothing, records nothing and reports nothing current without it", async () => {
    const f = await fixture();
    const a = await f.build("a");
    const b = await f.build("b");
    await f.publish(a.dir);
    await f.publish(b.dir, { interrupt: (step) => { if (step === "pointer-written") throw new Error("stopped"); } });
    const before = await tree(f.home);
    const recordBefore = await lstat(join(f.state, "record.json"));
    f.authority.valid = false;
    for (const source of [a.dir, b.dir]) expect(await f.publish(source)).toEqual({ status: "refused", reason: "authority_lost" });
    expect(await tree(f.home)).toEqual(before);
    expect((await lstat(join(f.state, "record.json"))).ino).toBe(recordBefore.ino);
  });

  it("asks it on entry, before taking the lock or reading its state, and again before saying the build is current", async () => {
    const f = await fixture();
    const a = await f.build("a");
    await f.publish(a.dir);
    const lockFree: boolean[] = [];
    let calls = 0;
    const probing = {
      home: f.home,
      async confirm() {
        calls += 1;
        const database = new DatabaseSync(join(f.state, "lock.sqlite"), { timeout: 0 });
        try {
          database.exec(PUBLICATION_LOCK_SQL);
          database.exec("ROLLBACK");
          lockFree.push(true);
        } catch {
          lockFree.push(false);
        } finally {
          database.close();
        }
        // Lost right after the first answer.
        if (calls > 1) throw new Error("authority lost");
      },
      live: () => true,
    };
    expect(await publishStableExtension({ source: a.dir, authority: probing })).toEqual({ status: "refused", reason: "authority_lost" });
    expect(lockFree[0]).toBe(true);
  });

  it("asks it again before every change", async () => {
    const f = await fixture();
    const a = await f.build("a");
    const writes: string[] = [];
    let confirmations = 0;
    const counted = { home: f.home, async confirm() { confirmations += 1; }, live: () => true };
    await publishStableExtension({ source: a.dir, authority: counted, interrupt: (step) => { writes.push(`${step}@${String(confirmations)}`); } });
    // One on entry, one per directory, lock, record update and rename; each step follows a fresh one.
    expect(confirmations).toBeGreaterThanOrEqual(12);
    const seen = writes.map((entry) => Number(entry.split("@")[1]));
    expect(seen).toEqual([...seen].sort((left, right) => left - right));
  });
});

describe("what changes while the authority answers", () => {
  /** An authority that runs `change` once, during its `at`-th answer (or the first answer `at` accepts). */
  function changingAuthority(f: Fixture, at: number | (() => Promise<boolean>), change: () => Promise<void>): ExtensionPublicationAuthority & { calls: number } {
    let done = false;
    const authority = {
      home: f.home, calls: 0,
      async confirm() {
        authority.calls += 1;
        if (done) return;
        if (typeof at === "number" ? authority.calls === at : await at()) {
          done = true;
          await change();
        }
      },
      live: () => true,
    };
    return authority;
  }

  it.each([
    ["pointer-written", (f: Fixture, pending: Record<string, string>) => join(f.stable, pending.temp!)],
    ["staging-written", (f: Fixture, pending: Record<string, string>) => join(f.stable, "b", pending.staging!, "background.js")],
  ] as const)("never removes an interrupted %s file whose bytes change in place while recovery asks, and counts it", async (at, pathOf) => {
    const f = await fixture();
    const a = await f.build("a");
    await f.publish(a.dir, { interrupt: (step) => { if (step === at) throw new Error("stopped"); } });
    const path = pathOf(f, (await record(f.state)).pending as Record<string, string>);
    const inode = (await lstat(path)).ino;
    const changed = Buffer.alloc((await readFile(path)).byteLength, 0x58);
    // The second answer is the one recovery waits for right before it would remove the file.
    const authority = changingAuthority(f, 2, async () => { await writeFile(path, changed); });
    expect(await publishStableExtension({ source: a.dir, authority })).toMatchObject({ status: "published", build: a.build });
    expect(authority.calls).toBeGreaterThanOrEqual(2);
    expect((await readFile(path)).equals(changed)).toBe(true);
    expect((await lstat(path)).ino).toBe(inode);
    expect((await record(f.state)).leftovers).toHaveLength(1);
  });

  it("does not say the build is current when the pointer changes during the last answer", async () => {
    const f = await fixture();
    const a = await f.build("a");
    await f.publish(a.dir);
    const pointer = join(f.stable, "manifest.json");
    const authority = changingAuthority(f, 2, async () => { await writeFile(pointer, "fictional marker"); });
    expect(await publishStableExtension({ source: a.dir, authority })).toEqual({ status: "refused", reason: "pointer_modified" });
    expect(await readFile(pointer, "utf8")).toBe("fictional marker");
  });

  it("does not say the build is current when one of its files changes during the last answer", async () => {
    const f = await fixture();
    const a = await f.build("a");
    await f.publish(a.dir);
    const file = join(f.stable, "b", a.build, "content.js");
    const authority = changingAuthority(f, 2, async () => { await writeFile(file, "// fictional change\n"); });
    expect(await publishStableExtension({ source: a.dir, authority })).toEqual({ status: "refused", reason: "build_modified" });
  });

  it.each([
    ["the pointer", (f: Fixture) => join(f.stable, "manifest.json"), "pointer_modified"],
    ["a file of the build", (f: Fixture, build: string) => join(f.stable, "b", build, "content.js"), "build_modified"],
  ] as const)("does not say published when %s changes during the answer for the final record update", async (_label, pathOf, reason) => {
    const f = await fixture();
    const a = await f.build("a");
    const b = await f.build("b");
    await f.publish(a.dir);
    let renamed = false;
    const authority = changingAuthority(f, async () => renamed, async () => { await writeFile(pathOf(f, b.build), "fictional change\n"); });
    const outcome = await publishStableExtension({ source: b.dir, authority, interrupt: (step) => { if (step === "pointer-renamed") renamed = true; } });
    expect(outcome).toEqual({ status: "uncertain", build: b.build });
    // Never repaired: the next publication stops on it too.
    expect(await f.publish(b.dir)).toEqual({ status: "refused", reason });
  });

  it("never lets SQLite open its lock next to a journal that appeared while the authority answered", async () => {
    const f = await fixture();
    const a = await f.build("a");
    const journal = join(f.state, "lock.sqlite-journal");
    // The answer right before the lock file is created: the private state exists, the lock does not.
    const authority = changingAuthority(f, async () => await exists(f.state) && !await exists(join(f.state, "lock.sqlite")),
      async () => { await writeFile(journal, "fictional journal bytes"); });
    expect(await publishStableExtension({ source: a.dir, authority })).toEqual({ status: "refused", reason: "foreign_entry" });
    expect(await readFile(journal, "utf8")).toBe("fictional journal bytes");
    expect(await exists(f.stable)).toBe(false);
  });

  it("stops at the next record update when a journal appears beside its lock while it publishes, and leaves it", async () => {
    const f = await fixture();
    const a = await f.build("a");
    const b = await f.build("b");
    await f.publish(a.dir);
    const pointerA = await readFile(join(f.stable, "manifest.json"));
    const journal = join(f.state, "lock.sqlite-journal");
    const outcome = await f.publish(b.dir, { interrupt: async (step) => {
      if (step === "staging-written") await writeFile(journal, "fictional journal bytes");
    } });
    expect(outcome).toEqual({ status: "refused", reason: "foreign_entry" });
    expect(await readFile(journal, "utf8")).toBe("fictional journal bytes");
    expect((await readFile(join(f.stable, "manifest.json"))).equals(pointerA)).toBe(true);
    expect((await lstat(join(f.state, "lock.sqlite"))).size).toBe(0);
  });

  it("never writes its record into a private directory put in place of the locked one while the authority answered", async () => {
    const f = await fixture();
    const a = await f.build("a");
    const moved = join(f.base, "moved-state");
    // The answer for the first record update of a new folder: b/ exists, no record yet.
    const authority = changingAuthority(f, async () => await exists(join(f.stable, "b")) && !await exists(join(f.state, "record.json")), async () => {
      await rename(f.state, moved);
      await mkdir(f.state, { mode: 0o700 });
    });
    expect(await publishStableExtension({ source: a.dir, authority })).toEqual({ status: "refused", reason: "root_replaced" });
    expect(await readdir(f.state)).toEqual([]);
    expect(await readdir(moved)).toEqual(["lock.sqlite"]);
  });

  it("never writes a staged file into a directory put in place of the one it created", async () => {
    const f = await fixture();
    const a = await f.build("a");
    let swapped = "";
    const outcome = await f.publish(a.dir, { interrupt: async (step) => {
      if (step !== "staging-file" || swapped !== "") return;
      const staging = ((await record(f.state)).pending as { staging: string }).staging;
      swapped = join(f.stable, "b", staging);
      await rename(swapped, join(f.base, "moved-staging"));
      await mkdir(swapped, { mode: 0o700 });
    } });
    expect(outcome).toEqual({ status: "refused", reason: "staging_mismatch" });
    expect(await readdir(swapped)).toEqual([]);
    expect(await readdir(join(f.base, "moved-staging"))).toHaveLength(1);
  });
});

describe("another process", () => {
  /** A separate Node process taking the same lock the way the publisher does. */
  function holder(state: string): { readonly locked: Promise<string>; stop(): void; kill(): Promise<void> } {
    const script = `
      const { DatabaseSync } = require("node:sqlite");
      const database = new DatabaseSync(process.argv[1], { timeout: 0 });
      try { database.exec(process.argv[2]); process.stdout.write("locked\\n"); }
      catch { process.stdout.write("busy\\n"); process.exit(0); }
      process.stdin.resume();
      process.stdin.on("end", () => { database.exec("ROLLBACK"); database.close(); process.exit(0); });`;
    const child = spawn(process.execPath, ["-e", script, join(state, "lock.sqlite"), PUBLICATION_LOCK_SQL], { stdio: ["pipe", "pipe", "inherit"] });
    const locked = new Promise<string>((resolve) => { child.stdout.once("data", (data: Buffer) => resolve(data.toString().trim())); });
    const exited = new Promise<void>((resolve) => { child.once("exit", () => resolve()); });
    return { locked, stop: () => child.stdin.end(), kill: async () => { child.kill("SIGKILL"); await exited; } };
  }

  it("waits its turn while another process holds the lock, and goes on after that process dies", async () => {
    const f = await fixture();
    const a = await f.build("a");
    const b = await f.build("b");
    await f.publish(a.dir);
    const other = holder(f.state);
    expect(await other.locked).toBe("locked");
    const before = await tree(f.home);
    expect(await f.publish(b.dir)).toEqual({ status: "refused", reason: "busy" });
    expect(await tree(f.home)).toEqual(before);
    // A crash releases it: nothing to clean up or break.
    await other.kill();
    expect(await f.publish(b.dir)).toEqual({ status: "published", build: b.build, staged: true });
  });

  it("keeps another process out while it publishes", async () => {
    const f = await fixture();
    const a = await f.build("a");
    const b = await f.build("b");
    await f.publish(a.dir);
    let other: ReturnType<typeof holder> | undefined;
    let answer = "";
    expect(await f.publish(b.dir, { interrupt: async (step) => {
      if (step !== "staging-written") return;
      other = holder(f.state);
      answer = await other.locked;
    } })).toEqual({ status: "published", build: b.build, staged: true });
    expect(answer).toBe("busy");
    other?.stop();
  });
});

describe("the retention bound", () => {
  it(`stops at ${String(STABLE_EXTENSION_MAX_BUILDS)} builds instead of deleting one, and still points back at a kept build`, async () => {
    const f = await fixture();
    const published: string[] = [];
    for (let index = 0; index < STABLE_EXTENSION_MAX_BUILDS; index += 1) {
      const next = await f.build(`build-${String(index)}`);
      expect(await f.publish(next.dir)).toMatchObject({ status: "published" });
      published.push(next.build);
    }
    const pointer = await readFile(join(f.stable, "manifest.json"));
    const extra = await f.build("one-too-many");
    expect(await f.publish(extra.dir)).toEqual({ status: "refused", reason: "retention_full" });
    expect((await readFile(join(f.stable, "manifest.json"))).equals(pointer)).toBe(true);
    expect((await readdir(join(f.stable, "b"))).sort()).toEqual([...published].sort());
    const first = join(f.base, "source-1");
    expect(await f.publish(first)).toEqual({ status: "published", build: published[0], staged: false });
  }, 60_000);

  it("makes room only when the owner removes builds by hand, and forgets just those", async () => {
    const f = await fixture();
    const published: string[] = [];
    for (let index = 0; index < STABLE_EXTENSION_MAX_BUILDS; index += 1) {
      published.push((await f.publish((await f.build(`build-${String(index)}`)).dir) as { build: string }).build);
    }
    const extra = await f.build("one-too-many");
    expect(await f.publish(extra.dir)).toEqual({ status: "refused", reason: "retention_full" });
    // The owner deletes the two oldest builds themselves.
    for (const build of published.slice(0, 2)) await rm(join(f.stable, "b", build), { recursive: true });
    expect(await f.publish(extra.dir)).toEqual({ status: "published", build: extra.build, staged: true });
    const kept = Object.keys((await record(f.state)).builds as Record<string, unknown>).sort();
    expect(kept).toEqual([...published.slice(2), extra.build].sort());
  }, 60_000);

  it("stops at 64 MiB in total instead of deleting a build", async () => {
    const f = await fixture();
    const filler = 15 * 1024 * 1024;
    for (let index = 0; index < 4; index += 1) {
      expect(await f.publish((await f.build(`large-${String(index)}`, { filler })).dir)).toMatchObject({ status: "published" });
    }
    expect(await f.publish((await f.build("large-4", { filler })).dir)).toEqual({ status: "refused", reason: "retention_full" });
    expect(await readdir(join(f.stable, "b"))).toHaveLength(4);
  }, 60_000);
});
