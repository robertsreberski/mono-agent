import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, readdir, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { buildExtension } from "../../extension/build.mjs";
import * as identity from "../browser-extension-build.js";
import { EXTENSION_BUILD_PLACEHOLDER, extensionBuildRecord, stampExtensionBuild } from "../browser-extension-build.js";
import { CHROME_EXTENSION_MANIFEST_KEY } from "../browser-extension.js";
import {
  publishStableExtension, stableRootManifest, STABLE_EXTENSION_MAX_BUILDS,
  type ExtensionPublicationAuthority, type PublicationStep, type PublishStableExtensionOptions,
} from "../browser-extension-publisher.js";
import { temporaryRoot } from "./helpers.js";

/**
 * The dormant publisher of the stable Chrome folder, in disposable fixture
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
    publish: (dir, extra = {}) => publishStableExtension({ source: dir, authority, ...extra }),
  };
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
    expect((await readdir(join(f.stable, "b"))).sort()).toEqual([a.build, b.build].sort());
    expect(await filesOf(join(f.stable, "b", b.build))).toEqual(await filesOf(b.dir));
    expect(await tree(join(f.stable, "b", a.build))).toEqual(copyOfA);
    expect(await record(f.state)).toMatchObject({ pointer: { build: b.build }, pending: null, leftovers: [] });
  });

  it("removes a half-written file of its own staging, but leaves a staging file someone changed and counts it", async () => {
    const f = await fixture();
    const a = await f.build("a");
    const stop = (at: PublicationStep) => (step: PublicationStep) => { if (step === at) throw new Error("stopped"); };
    await f.publish(a.dir, { interrupt: stop("staging-written") });
    const pending = (await record(f.state)).pending as { staging: string };
    const staging = join(f.stable, "b", pending.staging);
    // A crash mid-write: a byte-exact prefix of the intended file.
    await truncate(join(staging, "background.js"), 10);
    expect(await f.publish(a.dir)).toEqual({ status: "published", build: a.build, staged: true });
    expect(await exists(staging)).toBe(false);

    const b = await f.build("b");
    await f.publish(b.dir, { interrupt: stop("staging-written") });
    const second = join(f.stable, "b", ((await record(f.state)).pending as { staging: string }).staging);
    await writeFile(join(second, "content.js"), "// not what was written\n");
    expect(await f.publish(b.dir)).toEqual({ status: "published", build: b.build, staged: true });
    expect(await readFile(join(second, "content.js"), "utf8")).toBe("// not what was written\n");
    expect((await record(f.state)).leftovers).toEqual([{ name: ((await record(f.state)).leftovers[0] as { name: string }).name, bytes: expect.any(Number) }]);
    expect(((await record(f.state)).leftovers[0] as { name: string }).name).toBe(second.split("/").at(-1));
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

  it("is not stopped by its own record update that a crash left half written", async () => {
    const f = await fixture();
    const a = await f.build("a");
    await f.publish(a.dir);
    await writeFile(join(f.state, "record.json.next"), "{\"schema\":1,", { mode: 0o600 });
    const b = await f.build("b");
    expect(await f.publish(b.dir)).toMatchObject({ status: "published", build: b.build });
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

  it("never writes over a build directory it did not record, even one with the same bytes, and leaves other entries in b/ alone", async () => {
    const f = await fixture();
    const a = await f.build("a");
    const b = await f.build("b");
    await f.publish(a.dir);
    await writeFile(join(f.stable, "b", "notes.txt"), "the user's notes");
    await mkdir(join(f.stable, "b", b.build));
    for (const name of await readdir(b.dir)) await writeFile(join(f.stable, "b", b.build, name), await readFile(join(b.dir, name)));
    const before = await tree(f.stable);
    expect(await f.publish(b.dir)).toEqual({ status: "refused", reason: "foreign_build" });
    expect(await tree(f.stable)).toEqual(before);
    const c = await f.build("c");
    expect(await f.publish(c.dir)).toMatchObject({ status: "published", build: c.build });
    expect(await readFile(join(f.stable, "b", "notes.txt"), "utf8")).toBe("the user's notes");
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
    await rm(f.stable, { recursive: true });
    await mkdir(f.stable, { mode: 0o700 });
    expect(await f.publish(b.dir)).toEqual({ status: "refused", reason: "root_replaced" });
    expect(await readdir(f.stable)).toEqual([]);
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
    expect(await publishStableExtension({ source: a.dir, authority: { home: "relative/home", confirm: f.authority.confirm } }))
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

  it("refuses group-writable directories it would write in, and links among its own files", async () => {
    const f = await fixture();
    const a = await f.build("a");
    const b = await f.build("b");
    await mkdir(join(f.home, ".mono-agent"), { mode: 0o700 });
    await chmod(join(f.home, ".mono-agent"), 0o775);
    expect(await f.publish(a.dir)).toEqual({ status: "refused", reason: "unsafe_path" });
    await chmod(join(f.home, ".mono-agent"), 0o700);
    await f.publish(a.dir);
    const outside = join(f.base, "outside.json");
    await writeFile(outside, "{}");
    await rm(join(f.state, "record.json.next"), { force: true });
    await symlink(outside, join(f.state, "record.json.next"));
    expect(await f.publish(b.dir)).toEqual({ status: "refused", reason: "unsafe_path" });
    expect(await readFile(outside, "utf8")).toBe("{}");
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
