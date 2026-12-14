import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";

import type { RuntimeMarker } from "../provenance/runtime-provenance.js";
import { buildWebLaunchdProgramArguments, WEB_LAUNCHD_LABEL } from "../service/launchd/launchd.js";
import { ClosureExtensionError, closureExtensionFiles } from "../service/managed-runtime/closure-extension-files.js";
import { writeClosureManifest } from "../service/managed-runtime/installed-closure.js";
import { runtimeLayout, runtimeLayoutForRoot } from "../service/managed-runtime/layout.js";
import { captureExecutionClosure, materializeExactExecutionClosure } from "../service/managed-runtime/source-closure.js";
import { accountHomeDirectory } from "../host/account-home.js";
import { acquireFilesystemLifecycleLock, filesystemLifecycleLockLocation } from "../service/launchd/launchd-lifecycle-lock.js";
import {
  MANAGED_CHROME_EXTENSION_LIFECYCLE_WAIT_MS, managedChromeExtensionDeps, prepareManagedChromeExtensionPublication, runningWebEntry, type ManagedChromeExtensionDeps,
} from "../service/web/chrome-extension-authority.js";
import { withWebLifecycleLock } from "../service/web/service.js";
import { managedWebPaths } from "../service/web/web-maintenance-paths.js";
import { observeWebLifecycle } from "../service/web/web-lifecycle-fence.js";
import { servingConsoleMatchesRecord, type WebRecordBinding } from "../service/update/inventory.js";

/**
 * The managed console's Chrome-folder publication authority and its verified
 * source, against fictional managed runtimes in private scratch homes: no
 * launchd, no real runtime, no account home. Each runtime is written by the
 * managed runtime's own materializer and closure-manifest writer from two
 * minimal fictional packages, and the web entry is Node's own resolution
 * (`import.meta.resolve`) from the materialized app.
 */

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const sha = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");
const VERSION = "1.2.3";
const STORE_SLOT = join("node_modules", ".mono-agent-store", `0001--mono-agent-web-${VERSION}`, "package");

interface Runtime {
  readonly base: string;
  readonly home: string;
  readonly installRoot: string;
  readonly appRoot: string;
  readonly cli: string;
  readonly node: string;
  /** The app's own `node_modules/@mono-agent/web` link, as the materializer wrote it. */
  readonly link: string;
  /** Node's resolution of `@mono-agent/web` from the materialized app. */
  readonly webEntry: string;
  readonly webRoot: string;
  readonly extension: string;
  readonly files: ReadonlyMap<string, Buffer>;
  /** Record the tree in its closure manifest (again), with the runtime's own writer, and return the manifest's hash. */
  seal(): Promise<string>;
  /** Node's resolution of `@mono-agent/web` from the app, now. */
  resolveWeb(): string;
}

interface RuntimeOptions {
  /** How the fictional app declares its web dependency (default: a direct, required one). */
  readonly webDependency?: "dependencies" | "optionalDependencies";
  /** Where the managed runtime goes: under the account home's managed runtimes (default) or a private place of its own. */
  readonly managed?: boolean;
}

/** Two minimal fictional source packages, laid out as a checkout links them, materialized into a managed runtime. */
async function runtime(options: RuntimeOptions = {}): Promise<Runtime> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "mono-agent-chrome-authority-")));
  roots.push(base);
  const source = join(base, "source");
  const appSource = join(source, "app");
  const webSource = join(source, "web");
  const files = new Map<string, Buffer>([
    ["manifest.json", Buffer.from("{\"manifest_version\":3,\"name\":\"Example\"}\n")],
    ["background.js", Buffer.from("// fictional worker\n")],
    ["content.js", Buffer.from("// fictional content script\n")],
  ]);
  for (const directory of [join(appSource, "dist"), join(appSource, "node_modules", "@mono-agent"), join(webSource, "dist"), join(webSource, "extension", "dist")]) {
    mkdirSync(directory, { recursive: true });
  }
  writeFileSync(join(appSource, "package.json"), JSON.stringify({
    name: "@mono-agent/app", version: VERSION, type: "module", [options.webDependency ?? "dependencies"]: { "@mono-agent/web": VERSION },
  }));
  writeFileSync(join(appSource, "dist", "cli.js"), "// fictional CLI\n");
  writeFileSync(join(webSource, "package.json"), JSON.stringify({
    name: "@mono-agent/web", version: VERSION, type: "module", exports: { ".": { import: "./dist/index.js" } },
  }));
  writeFileSync(join(webSource, "dist", "index.js"), "export const example = 1;\n");
  for (const [name, data] of files) writeFileSync(join(webSource, "extension", "dist", name), data);
  symlinkSync(join("..", "..", "..", "web"), join(appSource, "node_modules", "@mono-agent", "web"), "dir");

  const home = join(base, "home", "morgan");
  const installRoot = options.managed === false
    ? join(base, "private", "runtime")
    : join(home, ".mono-agent", "runtimes", "agent-app", VERSION, "darwin-arm64-abi-137", `${"a".repeat(64)}-${"b".repeat(64)}`);
  mkdirSync(installRoot, { recursive: true, mode: 0o700 });
  for (let path = installRoot; path !== base; path = dirname(path)) chmodSync(path, 0o700);
  const captured = await captureExecutionClosure(appSource, []);
  await materializeExactExecutionClosure({
    stagingDir: installRoot, packageVersion: VERSION, packageSource: appSource, nodePath: process.execPath,
    additionalPackages: [], expectedSourceClosureSha256: captured.sourceClosureSha256,
  });
  writeFileSync(join(installRoot, ".mono-agent-runtime.json"), "{\"fictional\":\"marker\"}\n", { mode: 0o600 });
  const layout = runtimeLayoutForRoot(runtimeLayout(home, {
    packageVersion: VERSION, cliSha256: "a".repeat(64), sourceClosureSha256: "b".repeat(64), nodeAbi: "137", platform: "darwin", arch: "arm64",
  }, "fixture", 0), installRoot);
  const appRoot = join(installRoot, "node_modules", "@mono-agent", "app");
  const resolveWeb = (): string => {
    const resolved = spawnSync(process.execPath, ["--input-type=module", "-e", "process.stdout.write(import.meta.resolve('@mono-agent/web'))"], {
      cwd: join(appRoot, "dist"), encoding: "utf8",
    });
    if (resolved.status !== 0) throw new Error(`resolution failed: ${resolved.stderr}`);
    return fileURLToPath(resolved.stdout);
  };
  const webEntry = resolveWeb();
  const webRoot = dirname(dirname(webEntry));
  const node = join(base, "bin", "node");
  mkdirSync(dirname(node), { recursive: true });
  writeFileSync(node, "");
  const r: Runtime = {
    base, home, installRoot, appRoot, cli: join(appRoot, "dist", "cli.js"), node,
    link: join(appRoot, "node_modules", "@mono-agent", "web"), webEntry, webRoot, extension: join(webRoot, "extension", "dist"), files,
    seal: async () => await writeClosureManifest(layout),
    resolveWeb,
  };
  await r.seal();
  return r;
}

const manifestPath = (r: Runtime): string => join(r.installRoot, ".mono-agent-closure.json");
/** Rewrite the recorded closure manifest by hand (as nothing in the runtime ever would) and return the hash to pin. */
function editManifest(r: Runtime, edit: (entries: Array<Record<string, string>>) => Array<Record<string, string>>): string {
  const manifest = JSON.parse(readFileSync(manifestPath(r), "utf8")) as { schema: string; entries: Array<Record<string, string>> };
  const bytes = Buffer.from(`${JSON.stringify({ ...manifest, entries: edit(manifest.entries) }, null, 2)}\n`);
  writeFileSync(manifestPath(r), bytes, { mode: 0o600 });
  return sha(bytes);
}
/** Rewrite the closure's package-lock.json, then record it again with the runtime's own writer. */
async function editLock(r: Runtime, edit: (packages: Record<string, Record<string, unknown>>) => void): Promise<string> {
  const path = join(r.installRoot, "package-lock.json");
  const lock = JSON.parse(readFileSync(path, "utf8")) as { packages: Record<string, Record<string, unknown>> };
  edit(lock.packages);
  writeFileSync(path, `${JSON.stringify(lock, null, 2)}\n`);
  return await r.seal();
}
/** Point the app's own link somewhere else, relatively. */
function retarget(r: Runtime, to: string): void {
  unlinkSync(r.link);
  symlinkSync(relative(dirname(r.link), to), r.link, "dir");
}
/** A second store slot with the same name, version and bytes, which the app does not link to. */
function unrelatedSlot(r: Runtime): string {
  const slot = join(r.installRoot, "node_modules", ".mono-agent-store", `0002--mono-agent-web-${VERSION}`, "package");
  cpSync(r.webRoot, slot, { recursive: true, verbatimSymlinks: true });
  return slot;
}

const verify = async (r: Runtime, extra: Partial<{ closureManifestSha256: string; webEntry: string }> = {}) =>
  await closureExtensionFiles({ installRoot: r.installRoot, closureManifestSha256: await r.seal(), webEntry: r.webEntry, ...extra });

const reason = async (promise: Promise<unknown>): Promise<string> =>
  await promise.then(() => "resolved", (error: unknown) => (error instanceof ClosureExtensionError ? error.reason : `other: ${String(error)}`));

describe("the extension build of the running managed runtime", () => {
  it("is exactly the bytes its pinned closure manifest records for the web package the app's own store link gives it", async () => {
    const r = await runtime({ managed: false });
    // The real materializer's layout and Node's own resolution: a store slot reached through the app's link.
    expect(r.webEntry).toBe(join(r.installRoot, STORE_SLOT, "dist", "index.js"));
    expect(readlinkSync(r.link)).toBe(join("..", "..", "..", "..", ".mono-agent-store", `0001--mono-agent-web-${VERSION}`, "package"));
    const files = await verify(r);
    expect([...files.keys()].sort()).toEqual([...r.files.keys()].sort());
    for (const [name, data] of r.files) expect(files.get(name)?.equals(data)).toBe(true);
  });

  it("refuses a closure manifest the marker does not pin", async () => {
    const r = await runtime({ managed: false });
    expect(await reason(closureExtensionFiles({ installRoot: r.installRoot, closureManifestSha256: "c".repeat(64), webEntry: r.webEntry }))).toBe("manifest_mismatch");
  });

  it.each([
    ["a file changed after the closure was recorded", async (r: Runtime, pinned: string) => {
      writeFileSync(join(r.extension, "content.js"), "// fictional change\n");
      return pinned;
    }],
    ["a file the closure does not record", async (r: Runtime, pinned: string) => {
      writeFileSync(join(r.extension, "extra.js"), "// fictional extra\n");
      return pinned;
    }],
    ["a recorded file that is gone", async (r: Runtime, pinned: string) => {
      unlinkSync(join(r.extension, "content.js"));
      return pinned;
    }],
    ["a file replaced by a link to the same bytes", async (r: Runtime, pinned: string) => {
      const elsewhere = join(r.base, "content.js");
      writeFileSync(elsewhere, readFileSync(join(r.extension, "content.js")));
      unlinkSync(join(r.extension, "content.js"));
      symlinkSync(elsewhere, join(r.extension, "content.js"));
      return pinned;
    }],
    ["a file with a second hard link", async (r: Runtime, pinned: string) => {
      linkSync(join(r.extension, "content.js"), join(r.base, "second-link.js"));
      return pinned;
    }],
    ["a file name a build may not have", async (r: Runtime) => {
      writeFileSync(join(r.extension, ".hidden.js"), "// fictional\n");
      return await r.seal();
    }],
    ["a nested directory in the build", async (r: Runtime) => {
      mkdirSync(join(r.extension, "nested"));
      writeFileSync(join(r.extension, "nested", "file.js"), "// nested\n");
      return await r.seal();
    }],
  ])("refuses %s", async (_label, change) => {
    const r = await runtime({ managed: false });
    const closureManifestSha256 = await change(r, await r.seal());
    expect(await reason(closureExtensionFiles({ installRoot: r.installRoot, closureManifestSha256, webEntry: r.webEntry }))).toBe("extension_mismatch");
  });

  it.each([
    ["an entry module outside the runtime", async (r: Runtime) => {
      const outside = join(r.base, "node_modules", "@mono-agent", "web", "dist", "index.js");
      mkdirSync(dirname(outside), { recursive: true });
      writeFileSync(outside, "export const example = 1;\n");
      return { webEntry: outside, pinned: await r.seal() };
    }],
    ["an entry module reached through a link", async (r: Runtime) => {
      const linked = join(r.installRoot, "node_modules", "@mono-agent", "web-link");
      symlinkSync(relative(dirname(linked), r.webRoot), linked, "dir");
      return { webEntry: join(linked, "dist", "index.js"), pinned: await r.seal() };
    }],
    ["another package's entry module", async (r: Runtime) => ({ webEntry: r.cli, pinned: await r.seal() })],
    ["a package there that is not @mono-agent/web", async (r: Runtime) => {
      writeFileSync(join(r.webRoot, "package.json"), JSON.stringify({ name: "@example/other", version: VERSION }));
      return { webEntry: r.webEntry, pinned: await r.seal() };
    }],
    ["a recorded package with the right name in the old adjacent place, which the app does not link to", async (r: Runtime) => {
      const adjacent = join(r.installRoot, "node_modules", "@mono-agent", "web");
      cpSync(r.webRoot, adjacent, { recursive: true, verbatimSymlinks: true });
      return { webEntry: join(adjacent, "dist", "index.js"), pinned: await r.seal() };
    }],
    ["a recorded store slot with the same name, version and bytes, which the app does not link to", async (r: Runtime) => {
      const slot = unrelatedSlot(r);
      return { webEntry: join(slot, "dist", "index.js"), pinned: await r.seal() };
    }],
    ["the app's link retargeted at another slot after the closure was recorded", async (r: Runtime) => {
      const slot = unrelatedSlot(r);
      const pinned = await r.seal();
      retarget(r, slot);
      // Node now resolves there, and the bytes are identical: still not what the closure records.
      expect(r.resolveWeb()).toBe(join(slot, "dist", "index.js"));
      return { webEntry: r.resolveWeb(), pinned };
    }],
    ["the app's link retargeted at another slot and recorded so, which the lock does not record", async (r: Runtime) => {
      const slot = unrelatedSlot(r);
      retarget(r, slot);
      return { webEntry: r.resolveWeb(), pinned: await r.seal() };
    }],
    ["the app's link retargeted out of the runtime after the closure was recorded", async (r: Runtime) => {
      const pinned = await r.seal();
      const outside = join(r.base, "outside", "web");
      cpSync(r.webRoot, outside, { recursive: true, verbatimSymlinks: true });
      retarget(r, outside);
      return { webEntry: r.resolveWeb(), pinned };
    }],
    ["a closure that records the app's link escaping the runtime", async (r: Runtime) => {
      const outside = join(r.base, "outside", "web");
      cpSync(r.webRoot, outside, { recursive: true, verbatimSymlinks: true });
      retarget(r, outside);
      const linkPath = relative(r.installRoot, r.link);
      // The runtime's writer refuses an escaping link; only a hand-written manifest can record one.
      await expect(r.seal()).rejects.toThrow();
      const pinned = editManifest(r, (entries) => entries.map((entry) => (entry.path === linkPath ? { ...entry, target: readlinkSync(r.link) } : entry)));
      return { webEntry: r.resolveWeb(), pinned };
    }],
    ["a closure that does not record the app's link", async (r: Runtime) => {
      const linkPath = relative(r.installRoot, r.link);
      await r.seal();
      return { webEntry: r.webEntry, pinned: editManifest(r, (entries) => entries.filter((entry) => entry.path !== linkPath)) };
    }],
    ["a closure that records the app's link directory as a link", async (r: Runtime) => {
      const scope = relative(r.installRoot, dirname(r.link));
      await r.seal();
      return { webEntry: r.webEntry, pinned: editManifest(r, (entries) => entries.map((entry) => (entry.path === scope ? { ...entry, type: "symlink", target: "elsewhere" } : entry))) };
    }],
    ["a closure that records the extension directory behind a link", async (r: Runtime) => {
      const extension = relative(r.installRoot, dirname(r.extension));
      await r.seal();
      return { webEntry: r.webEntry, pinned: editManifest(r, (entries) => entries.map((entry) => (entry.path === extension ? { ...entry, type: "symlink", target: "elsewhere" } : entry))) };
    }],
    ["a lock in which the app depends on another version (a slot of the wrong version)", async (r: Runtime) => ({
      webEntry: r.webEntry,
      pinned: await editLock(r, (packages) => { (packages["node_modules/@mono-agent/app"]!.dependencies as Record<string, string>)["@mono-agent/web"] = "9.9.9"; }),
    })],
    ["a slot whose name is not the materializer's for that package and version, even when the lock claims it", async (r: Runtime) => {
      const slot = join(r.installRoot, "node_modules", ".mono-agent-store", `0002-example-other-${VERSION}`, "package");
      cpSync(r.webRoot, slot, { recursive: true, verbatimSymlinks: true });
      retarget(r, slot);
      const pinned = await editLock(r, (packages) => { packages[relative(r.installRoot, slot)] = { name: "@mono-agent/web", version: VERSION, dependencies: {} }; });
      return { webEntry: r.resolveWeb(), pinned };
    }],
    ["a lock that records the linked slot as another package", async (r: Runtime) => ({
      webEntry: r.webEntry,
      pinned: await editLock(r, (packages) => { packages[STORE_SLOT]!.name = "@example/other"; }),
    })],
  ])("refuses %s", async (_label, change) => {
    const r = await runtime({ managed: false });
    const { webEntry, pinned } = await change(r);
    expect(await reason(closureExtensionFiles({ installRoot: r.installRoot, closureManifestSha256: pinned, webEntry }))).toBe("web_package_mismatch");
  });

  it("refuses a web package the app depends on only optionally, though the runtime links it", async () => {
    const r = await runtime({ managed: false, webDependency: "optionalDependencies" });
    expect(r.webEntry).toBe(join(r.installRoot, STORE_SLOT, "dist", "index.js"));
    expect(await reason(verify(r))).toBe("web_package_mismatch");
  });

  it("refuses an install root others may read or that is not canonical", async () => {
    const r = await runtime({ managed: false });
    const pinned = await r.seal();
    expect(await reason(closureExtensionFiles({ installRoot: `${r.installRoot}/.`, closureManifestSha256: pinned, webEntry: r.webEntry }))).toBe("unsafe_root");
    chmodSync(r.installRoot, 0o755);
    expect(await reason(closureExtensionFiles({ installRoot: r.installRoot, closureManifestSha256: pinned, webEntry: r.webEntry }))).toBe("unsafe_root");
  });
});

interface Host {
  readonly r: Runtime;
  readonly deps: ManagedChromeExtensionDeps;
  readonly marker: RuntimeMarker;
  lease: boolean;
  record: WebRecordBinding | undefined;
  /** What launchd answers about the console; `real` runs the actual check against `printed`. */
  serving: "match" | "mismatch" | "unavailable" | "real";
  printed: string | undefined;
  readonly calls: { records: number; serving: number; provenance: number; observe: number };
}

async function host(): Promise<Host> {
  const r = await runtime();
  const manifestSha = await r.seal();
  const marker = { closureManifestSha256: manifestSha } as RuntimeMarker;
  // The managed console's own state directory, which it runs from.
  mkdirSync(join(r.home, ".mono-agent", "web"), { mode: 0o700 });
  const h: Host = {
    r, marker, lease: true, serving: "match", printed: undefined, calls: { records: 0, serving: 0, provenance: 0, observe: 0 },
    record: { host: "127.0.0.1", port: 5050, theme: "evergreen", controllerCli: r.cli, runtimeCli: r.cli, runtimeNode: r.node },
    deps: undefined as unknown as ManagedChromeExtensionDeps,
  };
  (h as { deps: ManagedChromeExtensionDeps }).deps = {
    platform: "darwin",
    uid: process.getuid!(),
    pid: 4242,
    execPath: r.node,
    cliPath: r.cli,
    fixtureScope: () => false,
    home: r.home,
    appPackageRoot: r.appRoot,
    webEntry: () => r.webEntry,
    lease: { held: () => h.lease },
    // The real, read-only look at the fixture home's lifecycle lock; short bounds for tests.
    lifecycle: {
      observe: async (home, uid) => {
        h.calls.observe += 1;
        return await observeWebLifecycle(home, uid);
      },
      waitMs: 5_000,
      pollMs: 10,
    },
    launchctl: async () => (h.printed === undefined ? { code: 113, stdout: "", stderr: "" } : { code: 0, stdout: h.printed, stderr: "" }),
    readRecord: async () => {
      h.calls.records += 1;
      return h.record;
    },
    serving: async (input) => {
      h.calls.serving += 1;
      return h.serving === "real" ? await servingConsoleMatchesRecord(input) : h.serving;
    },
    provenance: async (root) => {
      h.calls.provenance += 1;
      return root === r.appRoot ? marker : undefined;
    },
  };
  return h;
}

const prepared = async (h: Host) => {
  const result = await prepareManagedChromeExtensionPublication(h.deps);
  if (!result.ok) throw new Error(`refused: ${result.reason}`);
  return result;
};

describe("the managed console's Chrome-folder publication authority", () => {
  it("takes its production inputs only from this process, this package and the account home", () => {
    const lease = { held: (): boolean => true, signal: new AbortController().signal };
    const deps = managedChromeExtensionDeps(lease);
    expect(deps).toMatchObject({ platform: process.platform, pid: process.pid, execPath: process.execPath, cliPath: process.argv[1], home: accountHomeDirectory(), lease });
    // The real lifecycle look, waiting out a lifecycle command for at most five minutes.
    expect(deps.lifecycle).toMatchObject({ observe: observeWebLifecycle, waitMs: MANAGED_CHROME_EXTENSION_LIFECYCLE_WAIT_MS });
    expect(MANAGED_CHROME_EXTENSION_LIFECYCLE_WAIT_MS).toBe(300_000);
    // This package's root; the web entry is Node's own resolution from this package (`import.meta.resolve`, which Vitest lacks).
    expect(JSON.parse(readFileSync(join(deps.appPackageRoot, "package.json"), "utf8"))).toMatchObject({ name: "@mono-agent/app" });
    expect(deps.webEntry).toBe(runningWebEntry);
  });

  it("pins the verified runtime, hands over its verified build, and answers each confirmation afresh", async () => {
    const h = await host();
    const result = await prepared(h);
    expect(result.authority.home).toBe(h.r.home);
    for (const [name, data] of h.r.files) expect(result.files.get(name)?.equals(data)).toBe(true);
    expect(h.calls.provenance).toBe(1);
    const before = { ...h.calls };
    await result.authority.confirm();
    await result.authority.confirm();
    // Every answer reads the record and asks launchd again; provenance is pinned once, not re-run.
    expect(h.calls.records - before.records).toBe(2);
    expect(h.calls.serving - before.serving).toBe(2);
    expect(h.calls.provenance).toBe(1);
  });

  it.each([
    ["the lease is released", (h: Host) => { h.lease = false; }],
    ["launchd's console is another process or definition", (h: Host) => { h.serving = "mismatch"; }],
    ["launchd cannot say", (h: Host) => { h.serving = "unavailable"; }],
    ["the service record is gone", (h: Host) => { h.record = undefined; }],
    ["the record publishes another runtime CLI", (h: Host) => { h.record = { ...h.record!, runtimeCli: join(h.r.base, "other", "cli.js") }; }],
    ["the record has no controller", (h: Host) => { const { controllerCli: _omitted, ...rest } = h.record!; h.record = rest; }],
    ["the runtime's marker changed", (h: Host) => { writeFileSync(join(h.r.installRoot, ".mono-agent-runtime.json"), "{\"fictional\":\"other\"}\n", { mode: 0o600 }); }],
    ["the runtime's closure manifest was rewritten", async (h: Host) => { await h.r.seal(); }],
    ["the runtime root was replaced", (h: Host) => {
      renameSync(h.r.installRoot, `${h.r.installRoot}.moved`);
      mkdirSync(h.r.installRoot, { mode: 0o700 });
    }],
  ])("stops answering once %s", async (_label, change) => {
    const h = await host();
    const { authority } = await prepared(h);
    await expect(authority.confirm()).resolves.toBeUndefined();
    await change(h);
    await expect(authority.confirm()).rejects.toThrow("authority is lost");
  });

  it("checks the lease again after the slow reads of an answer", async () => {
    const h = await host();
    const { authority } = await prepared(h);
    const serving = h.deps.serving;
    (h.deps as { serving: ManagedChromeExtensionDeps["serving"] }).serving = async (input) => {
      const answer = await serving(input);
      h.lease = false;
      return answer;
    };
    await expect(authority.confirm()).rejects.toThrow("authority is lost");
  });

  it.each([
    ["on Linux", (h: Host) => ({ ...h.deps, platform: "linux" as const }), "unsupported_platform"],
    ["under the fixture account home", (h: Host) => ({ ...h.deps, fixtureScope: (): boolean => true }), "fixture_scope"],
    ["when the fixture scope cannot be read", (h: Host) => ({ ...h.deps, fixtureScope: (): boolean => { throw new Error("misconfigured"); } }), "fixture_scope"],
    ["for a home that is not canonical", (h: Host) => ({ ...h.deps, home: `${h.r.home}/.` }), "unsafe_home"],
    ["without the lease", (h: Host) => ({ ...h.deps, lease: { held: (): boolean => false } }), "lease_not_held"],
    ["when this process runs another CLI", (h: Host) => ({ ...h.deps, cliPath: join(h.r.base, "checkout", "dist", "cli.js") }), "runtime_unverified"],
    ["for a complete runtime copied outside the managed runtimes, even one that verifies and launchd runs", (h: Host) => {
      const elsewhere = join(h.r.base, "checkout", `${"a".repeat(64)}-${"b".repeat(64)}`);
      cpSync(h.r.installRoot, elsewhere, { recursive: true, verbatimSymlinks: true });
      const app = join(elsewhere, "node_modules", "@mono-agent", "app");
      h.record = { ...h.record!, runtimeCli: join(app, "dist", "cli.js") };
      return {
        ...h.deps, appPackageRoot: app, cliPath: join(app, "dist", "cli.js"), provenance: async () => h.marker,
        webEntry: () => join(elsewhere, STORE_SLOT, "dist", "index.js"),
      };
    }, "runtime_unverified"],
    ["when provenance does not verify", (h: Host) => ({ ...h.deps, provenance: async () => undefined }), "runtime_unverified"],
    ["when the runtime changes while provenance is verified", (h: Host) => ({ ...h.deps, provenance: async () => {
      writeFileSync(join(h.r.installRoot, ".mono-agent-runtime.json"), "{\"fictional\":\"swapped\"}\n", { mode: 0o600 });
      return h.marker;
    } }), "runtime_unverified"],
    ["when launchd's console is not this process", (h: Host) => ({ ...h.deps, serving: async () => "mismatch" as const }), "not_serving_console"],
    ["when the build does not match the closure", (h: Host) => {
      writeFileSync(join(h.r.extension, "content.js"), "// fictional change\n");
      return h.deps;
    }, "source_unverified"],
    ["when the app resolves a web package elsewhere", (h: Host) => ({ ...h.deps, webEntry: () => join(h.r.base, "web", "dist", "index.js") }), "source_unverified"],
    ["when the web package cannot be resolved", (h: Host) => ({ ...h.deps, webEntry: (): string => { throw new Error("not found"); } }), "source_unverified"],
  ] as const)("is refused %s", async (_label, depsOf, expected) => {
    const h = await host();
    expect(await prepareManagedChromeExtensionPublication(depsOf(h))).toEqual({ ok: false, reason: expected });
  });

  it("accepts only the exact managed launchd console that is this process", async () => {
    const h = await host();
    h.serving = "real";
    const definition = (cliPath: string) => buildWebLaunchdProgramArguments({
      label: WEB_LAUNCHD_LABEL, nodePath: h.r.node, cliPath, cwd: h.r.home, host: "127.0.0.1", port: 5050,
      theme: "evergreen", stdoutPath: "/dev/null", stderrPath: "/dev/null", environment: {},
    });
    const print = (args: readonly string[], pid: number) => [
      `${WEB_LAUNCHD_LABEL} = {`, `\tpath = /dev/null`, `\tprogram = ${args[0]!}`, `\tworking directory = ${h.r.home}`,
      "\targuments = {", ...args.map((argument) => `\t\t${argument}`), "\t}", `\tpid = ${String(pid)}`, "}",
    ].join("\n");
    h.printed = print(definition(h.r.cli), 4242);
    const { authority } = await prepared(h);
    await expect(authority.confirm()).resolves.toBeUndefined();
    // Another PID (a restarted or replacement worker), another runtime CLI, or nothing loaded: no authority.
    h.printed = print(definition(h.r.cli), 4343);
    await expect(authority.confirm()).rejects.toThrow("authority is lost");
    h.printed = print(definition(join(h.r.base, "other", "cli.js")), 4242);
    await expect(authority.confirm()).rejects.toThrow("authority is lost");
    h.printed = undefined;
    await expect(authority.confirm()).rejects.toThrow("authority is lost");
    h.printed = print(definition(h.r.cli), 4242);
    await expect(authority.confirm()).resolves.toBeUndefined();
  });
});

describe("a lifecycle command in progress", () => {
  /** The console's lifecycle lock in the fixture home, taken by the real lock code exactly as its lifecycle commands take it. */
  const target = (h: Host) => ({ label: WEB_LAUNCHD_LABEL, paths: managedWebPaths(h.r.home).launchd });
  const where = (h: Host) => filesystemLifecycleLockLocation(target(h));
  async function command(h: Host): Promise<() => Promise<void>> {
    const release = await acquireFilesystemLifecycleLock(target(h));
    if (release === undefined) throw new Error("the fixture lock was not taken");
    return release;
  }
  const pause = async (ms: number): Promise<void> => { await new Promise((resolve) => setTimeout(resolve, ms)); };
  const uid = process.getuid!();

  it("is watched exactly where the console's lifecycle commands take their lock, only by looking", async () => {
    const h = await host();
    const before = await observeWebLifecycle(h.r.home, uid);
    expect(before).toEqual({ kind: "quiet", stamp: expect.any(String) });
    // The production lock function the updater uses around its reads of the console.
    expect(await withWebLifecycleLock(managedWebPaths(h.r.home), 0, async () => await observeWebLifecycle(h.r.home, uid))).toEqual({ kind: "held" });
    const after = await observeWebLifecycle(h.r.home, uid);
    expect(after.kind).toBe("quiet");
    // Taking and releasing it shows: the two looks differ.
    expect(after).not.toEqual(before);
    expect(await observeWebLifecycle(h.r.home, uid)).toEqual(after);
  });

  it("hands nothing over for a console the command rolls back: it waits, proving nothing, then proves afresh", async () => {
    const h = await host();
    const release = await command(h);
    const pending = prepareManagedChromeExtensionPublication(h.deps);
    await pause(150);
    // Launchd and the record still name this console, but nothing is proved while the command decides.
    expect(h.calls.provenance + h.calls.records + h.calls.serving).toBe(0);
    expect(h.calls.observe).toBeGreaterThan(2);
    // The command finds it unhealthy and restores the previous console and its record.
    h.record = { ...h.record!, runtimeCli: join(h.r.base, "previous", "cli.js") };
    h.serving = "mismatch";
    await release();
    expect(await pending).toEqual({ ok: false, reason: "not_serving_console" });
  });

  it("hands over once the command that launched this console accepted it", async () => {
    const h = await host();
    const release = await command(h);
    const pending = prepareManagedChromeExtensionPublication(h.deps);
    await pause(150);
    expect(h.calls.provenance).toBe(0);
    await release();
    const result = await pending;
    expect(result.ok).toBe(true);
    // Proved after the command ended (once more if its release was still tidying the locks directory).
    expect(h.calls.provenance).toBeGreaterThanOrEqual(1);
    if (result.ok) await expect(result.authority.confirm()).resolves.toBeUndefined();
  });

  it("ends its wait once the console's lease is lost, even without a stop signal", async () => {
    const h = await host();
    const release = await command(h);
    const pending = prepareManagedChromeExtensionPublication(h.deps);
    await pause(50);
    h.lease = false;
    const lost = Date.now();
    expect(await pending).toEqual({ ok: false, reason: "lease_not_held" });
    // Well before its deadline: the lease is asked at every look.
    expect(Date.now() - lost).toBeLessThan(2_000);
    expect(h.calls.provenance).toBe(0);
    await release();
  });

  it("does not wait when no lifecycle command is in progress (launchd's own respawn)", async () => {
    const h = await host();
    expect((await prepareManagedChromeExtensionPublication(h.deps)).ok).toBe(true);
    // One look before the proof and one after it: no wait.
    expect(h.calls.observe).toBe(2);
    expect(h.calls.provenance).toBe(1);
  });

  it("ends its wait the moment the console stops, leaving the command's lock as it took it", async () => {
    const h = await host();
    const release = await command(h);
    const owner = readFileSync(join(where(h).lockDir, "owner.json"));
    const stop = new AbortController();
    // Looking only once a minute: only the console's stop can end this wait in time.
    const deps: ManagedChromeExtensionDeps = { ...h.deps, lease: { held: () => h.lease, signal: stop.signal }, lifecycle: { ...h.deps.lifecycle, pollMs: 60_000, waitMs: 120_000 } };
    const pending = prepareManagedChromeExtensionPublication(deps);
    await pause(50);
    const stopped = Date.now();
    stop.abort();
    expect(await pending).toEqual({ ok: false, reason: "lease_not_held" });
    expect(Date.now() - stopped).toBeLessThan(2_000);
    expect(h.calls.provenance).toBe(0);
    expect(readFileSync(join(where(h).lockDir, "owner.json")).equals(owner)).toBe(true);
    await release();
    expect(existsSync(where(h).lockDir)).toBe(false);
  });

  it("refuses when the command still holds the lock at its deadline, proving nothing and leaving the lock alone", async () => {
    const h = await host();
    const release = await command(h);
    const owner = readFileSync(join(where(h).lockDir, "owner.json"));
    expect(await prepareManagedChromeExtensionPublication({ ...h.deps, lifecycle: { ...h.deps.lifecycle, waitMs: 150 } }))
      .toEqual({ ok: false, reason: "lifecycle_busy" });
    expect(h.calls.provenance).toBe(0);
    expect(readFileSync(join(where(h).lockDir, "owner.json")).equals(owner)).toBe(true);
    await release();
  });

  it.each([
    ["the lock is a link", (h: Host) => { mkdirSync(where(h).locksDir, { mode: 0o700 }); symlinkSync(h.r.base, where(h).lockDir); }],
    ["the lock is a file", (h: Host) => { mkdirSync(where(h).locksDir, { mode: 0o700 }); writeFileSync(where(h).lockDir, ""); }],
    ["others may write the locks directory", (h: Host) => { mkdirSync(where(h).locksDir); chmodSync(where(h).locksDir, 0o770); }],
    ["the locks directory is a link", (h: Host) => { mkdirSync(join(h.r.base, "elsewhere"), { mode: 0o700 }); symlinkSync(join(h.r.base, "elsewhere"), where(h).locksDir); }],
    ["the console's state directory is missing", (h: Host) => { rmSync(where(h).managedRoot, { recursive: true }); }],
    ["others may write the console's state directory", (h: Host) => { chmodSync(where(h).managedRoot, 0o777); }],
  ])("is refused, proving nothing, when %s", async (_label, change) => {
    const h = await host();
    change(h);
    expect(await prepareManagedChromeExtensionPublication(h.deps)).toEqual({ ok: false, reason: "lifecycle_unverified" });
    expect(h.calls.provenance).toBe(0);
  });

  it("proves again when a lifecycle lock was taken and released while it proved", async () => {
    const h = await host();
    const provenance = h.deps.provenance;
    let first = true;
    const deps: ManagedChromeExtensionDeps = { ...h.deps, provenance: async (root) => {
      if (first) {
        first = false;
        await (await command(h))();
      }
      return await provenance(root);
    } };
    expect((await prepareManagedChromeExtensionPublication(deps)).ok).toBe(true);
    expect(h.calls.provenance).toBe(2);
  });

  it("gives up when lifecycle locks keep being taken around every proof", async () => {
    const h = await host();
    const provenance = h.deps.provenance;
    const deps: ManagedChromeExtensionDeps = { ...h.deps, provenance: async (root) => {
      await (await command(h))();
      return await provenance(root);
    } };
    expect(await prepareManagedChromeExtensionPublication(deps)).toEqual({ ok: false, reason: "lifecycle_busy" });
    expect(h.calls.provenance).toBe(4);
  });

  it("answers no confirmation while a lifecycle command is in progress, and again once it ended with this console in place", async () => {
    const h = await host();
    const { authority } = await prepared(h);
    await expect(authority.confirm()).resolves.toBeUndefined();
    const release = await command(h);
    await expect(authority.confirm()).rejects.toThrow("authority is lost");
    await release();
    await expect(authority.confirm()).resolves.toBeUndefined();
  });

  it("answers no confirmation when a command begins while it proves this process is the console", async () => {
    const h = await host();
    const { authority } = await prepared(h);
    let release: (() => Promise<void>) | undefined;
    const serving = h.deps.serving;
    (h.deps as { serving: ManagedChromeExtensionDeps["serving"] }).serving = async (input) => {
      const answer = await serving(input);
      release ??= await command(h);
      return answer;
    };
    await expect(authority.confirm()).rejects.toThrow("authority is lost");
    await release?.();
  });
});
