import { createHash } from "node:crypto";
import { chmodSync, cpSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { RuntimeMarker } from "../provenance/runtime-provenance.js";
import { buildWebLaunchdProgramArguments, WEB_LAUNCHD_LABEL } from "../service/launchd/launchd.js";
import { ClosureExtensionError, closureExtensionFiles } from "../service/managed-runtime/closure-extension-files.js";
import { accountHomeDirectory } from "../host/account-home.js";
import { managedChromeExtensionDeps, prepareManagedChromeExtensionPublication, runningWebEntry, type ManagedChromeExtensionDeps } from "../service/web/chrome-extension-authority.js";
import { servingConsoleMatchesRecord, type WebRecordBinding } from "../service/update/inventory.js";

/**
 * The managed console's Chrome-folder publication authority and its verified
 * source, against fictional managed runtimes in private scratch homes: no
 * launchd, no real runtime, no account home.
 */

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const sha = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");

/** The closure manifest of a tree, the way the managed runtime records one: real directories, files with their hash, links. */
function closureManifest(root: string): Buffer {
  const entries: Array<Record<string, string>> = [];
  const walk = (directory: string, prefix: string): void => {
    for (const name of readdirSync(directory).sort()) {
      if (prefix === "" && (name === ".mono-agent-closure.json" || name === ".mono-agent-runtime.json")) continue;
      const path = join(directory, name);
      const logical = prefix === "" ? name : `${prefix}/${name}`;
      const info = lstatSync(path);
      if (info.isSymbolicLink()) entries.push({ path: logical, type: "symlink", mode: "0755", target: "elsewhere" });
      else if (info.isDirectory()) {
        entries.push({ path: logical, type: "directory", mode: "0700" });
        walk(path, logical);
      } else entries.push({ path: logical, type: "file", mode: "0644", sha256: sha(readFileSync(path)) });
    }
  };
  walk(root, "");
  entries.sort((left, right) => (left.path! < right.path! ? -1 : 1));
  return Buffer.from(`${JSON.stringify({ schema: "mono-agent.execution-closure.v1", entries }, null, 2)}\n`);
}

interface Runtime {
  readonly base: string;
  readonly home: string;
  readonly installRoot: string;
  readonly appRoot: string;
  readonly cli: string;
  readonly node: string;
  readonly webEntry: string;
  readonly extension: string;
  readonly files: ReadonlyMap<string, Buffer>;
  /** Record the tree in its closure manifest (again) and return the manifest's hash. */
  seal(): string;
}

/** A fictional managed runtime under `<home>/.mono-agent/runtimes/agent-app/…`, with an extension build in its `@mono-agent/web`. */
function runtime(): Runtime {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "mono-agent-chrome-authority-")));
  roots.push(base);
  const home = join(base, "home", "morgan");
  const installRoot = join(home, ".mono-agent", "runtimes", "agent-app", "1.2.3", "darwin-arm64-abi-137", `${"a".repeat(64)}-${"b".repeat(64)}`);
  mkdirSync(installRoot, { recursive: true, mode: 0o700 });
  for (let path = installRoot; path !== base; path = dirname(path)) chmodSync(path, 0o700);
  const appRoot = join(installRoot, "node_modules", "@mono-agent", "app");
  const cli = join(appRoot, "dist", "cli.js");
  const webRoot = join(installRoot, "node_modules", "@mono-agent", "web");
  const webEntry = join(webRoot, "dist", "index.js");
  const extension = join(webRoot, "extension", "dist");
  for (const directory of [dirname(cli), dirname(webEntry), extension]) mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(join(appRoot, "package.json"), JSON.stringify({ name: "@mono-agent/app", version: "1.2.3" }));
  writeFileSync(cli, "// fictional CLI\n");
  writeFileSync(join(webRoot, "package.json"), JSON.stringify({ name: "@mono-agent/web", version: "1.2.3" }));
  writeFileSync(webEntry, "export const example = 1;\n");
  const files = new Map<string, Buffer>([
    ["manifest.json", Buffer.from("{\"manifest_version\":3,\"name\":\"Example\"}\n")],
    ["background.js", Buffer.from("// fictional worker\n")],
    ["content.js", Buffer.from("// fictional content script\n")],
  ]);
  for (const [name, data] of files) writeFileSync(join(extension, name), data);
  const node = join(base, "bin", "node");
  mkdirSync(dirname(node), { recursive: true });
  writeFileSync(node, "");
  writeFileSync(join(installRoot, ".mono-agent-runtime.json"), "{\"fictional\":\"marker\"}\n", { mode: 0o600 });
  const seal = (): string => {
    const manifest = closureManifest(installRoot);
    writeFileSync(join(installRoot, ".mono-agent-closure.json"), manifest, { mode: 0o600 });
    return sha(manifest);
  };
  seal();
  return { base, home, installRoot, appRoot, cli, node, webEntry, extension, files, seal };
}

const verify = async (r: Runtime, extra: Partial<{ installRoot: string; closureManifestSha256: string; webEntry: string }> = {}) =>
  await closureExtensionFiles({ installRoot: r.installRoot, closureManifestSha256: r.seal(), webEntry: r.webEntry, ...extra });

const reason = async (promise: Promise<unknown>): Promise<string> =>
  await promise.then(() => "resolved", (error: unknown) => (error instanceof ClosureExtensionError ? error.reason : `other: ${String(error)}`));

describe("the extension build of the running managed runtime", () => {
  it("is exactly the bytes its pinned closure manifest records for the @mono-agent/web the app resolves", async () => {
    const r = runtime();
    const files = await verify(r);
    expect([...files.keys()].sort()).toEqual([...r.files.keys()].sort());
    for (const [name, data] of r.files) expect(files.get(name)?.equals(data)).toBe(true);
  });

  it("refuses a closure manifest the marker does not pin", async () => {
    const r = runtime();
    r.seal();
    expect(await reason(closureExtensionFiles({ installRoot: r.installRoot, closureManifestSha256: "c".repeat(64), webEntry: r.webEntry }))).toBe("manifest_mismatch");
  });

  it.each([
    ["a file changed after the closure was recorded", (r: Runtime, pinned: string) => {
      writeFileSync(join(r.extension, "content.js"), "// fictional change\n");
      return pinned;
    }],
    ["a file the closure does not record", (r: Runtime, pinned: string) => {
      writeFileSync(join(r.extension, "extra.js"), "// fictional extra\n");
      return pinned;
    }],
    ["a recorded file that is gone", (r: Runtime, pinned: string) => {
      unlinkSync(join(r.extension, "content.js"));
      return pinned;
    }],
    ["a file replaced by a link to the same bytes, even when recorded so", (r: Runtime) => {
      const elsewhere = join(r.base, "content.js");
      writeFileSync(elsewhere, readFileSync(join(r.extension, "content.js")));
      unlinkSync(join(r.extension, "content.js"));
      symlinkSync(elsewhere, join(r.extension, "content.js"));
      return r.seal();
    }],
    ["a file with a second hard link", (r: Runtime) => {
      linkSync(join(r.extension, "content.js"), join(r.base, "second-link.js"));
      return r.seal();
    }],
    ["a file name a build may not have", (r: Runtime) => {
      writeFileSync(join(r.extension, ".hidden.js"), "// fictional\n");
      return r.seal();
    }],
    ["a nested directory in the build", (r: Runtime) => {
      mkdirSync(join(r.extension, "nested"));
      writeFileSync(join(r.extension, "nested", "file.js"), "// nested\n");
      return r.seal();
    }],
  ])("refuses %s", async (_label, change) => {
    const r = runtime();
    const pinned = r.seal();
    const closureManifestSha256 = change(r, pinned);
    expect(await reason(closureExtensionFiles({ installRoot: r.installRoot, closureManifestSha256, webEntry: r.webEntry }))).toBe("extension_mismatch");
  });

  it.each([
    ["an entry module outside the runtime", (r: Runtime) => {
      const outside = join(r.base, "node_modules", "@mono-agent", "web", "dist", "index.js");
      mkdirSync(dirname(outside), { recursive: true });
      writeFileSync(outside, "export const example = 1;\n");
      return outside;
    }],
    ["an entry module reached through a link", (r: Runtime) => {
      const linked = join(r.installRoot, "node_modules", "@mono-agent", "web-link");
      symlinkSync(dirname(dirname(r.webEntry)), linked);
      r.seal();
      return join(linked, "dist", "index.js");
    }],
    ["another package's entry module", (r: Runtime) => join(r.appRoot, "dist", "cli.js")],
    ["a package that is not @mono-agent/web", (r: Runtime) => {
      writeFileSync(join(dirname(dirname(r.webEntry)), "package.json"), JSON.stringify({ name: "@example/other" }));
      return r.webEntry;
    }],
  ])("refuses %s", async (_label, entryOf) => {
    const r = runtime();
    const webEntry = entryOf(r);
    expect(await reason(closureExtensionFiles({ installRoot: r.installRoot, closureManifestSha256: r.seal(), webEntry }))).toBe("web_package_mismatch");
  });

  it("refuses a web package the closure records behind a link, even with the same bytes", async () => {
    const r = runtime();
    const pinned = r.seal();
    // The recorded tree says extension/ is a link: never read through it.
    const manifest = JSON.parse(readFileSync(join(r.installRoot, ".mono-agent-closure.json"), "utf8")) as { entries: Array<Record<string, string>> };
    const entry = manifest.entries.find((item) => item.path === "node_modules/@mono-agent/web/extension")!;
    entry.type = "symlink";
    entry.target = "elsewhere";
    const rewritten = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
    writeFileSync(join(r.installRoot, ".mono-agent-closure.json"), rewritten, { mode: 0o600 });
    expect(pinned).not.toBe(sha(rewritten));
    expect(await reason(closureExtensionFiles({ installRoot: r.installRoot, closureManifestSha256: sha(rewritten), webEntry: r.webEntry }))).toBe("web_package_mismatch");
  });

  it("refuses an install root others may read or that is not canonical", async () => {
    const r = runtime();
    const pinned = r.seal();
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
  readonly calls: { records: number; serving: number; provenance: number };
}

function host(): Host {
  const r = runtime();
  const manifestSha = r.seal();
  const marker = { closureManifestSha256: manifestSha } as RuntimeMarker;
  const h: Host = {
    r, marker, lease: true, serving: "match", printed: undefined, calls: { records: 0, serving: 0, provenance: 0 },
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
    const lease = { held: (): boolean => true };
    const deps = managedChromeExtensionDeps(lease);
    expect(deps).toMatchObject({ platform: process.platform, pid: process.pid, execPath: process.execPath, cliPath: process.argv[1], home: accountHomeDirectory(), lease });
    // This package's root; the web entry is Node's own resolution from this package (`import.meta.resolve`, which Vitest lacks).
    expect(JSON.parse(readFileSync(join(deps.appPackageRoot, "package.json"), "utf8"))).toMatchObject({ name: "@mono-agent/app" });
    expect(deps.webEntry).toBe(runningWebEntry);
  });

  it("pins the verified runtime, hands over its verified build, and answers each confirmation afresh", async () => {
    const h = host();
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
    ["the runtime's closure manifest was replaced", (h: Host) => { h.r.seal(); }],
    ["the runtime root was replaced", (h: Host) => {
      renameSync(h.r.installRoot, `${h.r.installRoot}.moved`);
      mkdirSync(h.r.installRoot, { mode: 0o700 });
    }],
  ])("stops answering once %s", async (_label, change) => {
    const h = host();
    const { authority } = await prepared(h);
    await expect(authority.confirm()).resolves.toBeUndefined();
    change(h);
    await expect(authority.confirm()).rejects.toThrow("authority is lost");
  });

  it("checks the lease again after the slow reads of an answer", async () => {
    const h = host();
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
      cpSync(h.r.installRoot, elsewhere, { recursive: true });
      const app = join(elsewhere, "node_modules", "@mono-agent", "app");
      h.record = { ...h.record!, runtimeCli: join(app, "dist", "cli.js") };
      return {
        ...h.deps, appPackageRoot: app, cliPath: join(app, "dist", "cli.js"), provenance: async () => h.marker,
        webEntry: () => join(elsewhere, "node_modules", "@mono-agent", "web", "dist", "index.js"),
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
    const h = host();
    expect(await prepareManagedChromeExtensionPublication(depsOf(h))).toEqual({ ok: false, reason: expected });
  });

  it("accepts only the exact managed launchd console that is this process", async () => {
    const h = host();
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
