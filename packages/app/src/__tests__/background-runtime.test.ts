import { chmod, cp, link, lstat, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, symlink, writeFile, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import process from "node:process";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  attestManagedBackgroundRuntime,
  defaultManagedBackgroundRuntimeDeps,
  ensureManagedBackgroundRuntime as ensureManagedBackgroundRuntimeImpl,
  inspectManagedRuntimeSourceIdentity,
  verifyManagedRuntimeLaunch,
} from "../service/managed-runtime/background-runtime.js";
import type { ManagedBackgroundRuntimeDeps, ManagedRuntimeInstallInput, ManagedRuntimeProgress } from "../service/managed-runtime/types.js";
import { verifyManagedRuntimeMaintenanceEntrypoint } from "../service/managed-runtime/managed-runtime-maintenance-entry.js";
import { fingerprintClosureFile } from "../service/managed-runtime/installed-closure.js";
import { runtimeLayout } from "../service/managed-runtime/layout.js";
import { runtimeMarkerFromJson } from "../service/managed-runtime/marker.js";
import { verifyRuntimeFast } from "../service/managed-runtime/reuse-proof.js";
import { deduplicateSourceReuseProofLinks } from "../service/managed-runtime/source-closure.js";
import { MANAGED_BACKGROUND_WORKER_ENV, sanitizeManagedBackgroundWorkerEnvironment } from "../service/background/background-environment.js";
import type { ProcessIncarnation } from "@mono-agent/conversation/process-incarnation";

const io = vi.hoisted(() => ({
  beforeCopy: undefined as undefined | ((source: string) => Promise<void>),
  beforeLstat: undefined as undefined | ((path: string) => Promise<void>),
  beforeRead: undefined as undefined | ((path: string) => Promise<void>),
  beforeRename: undefined as undefined | ((source: string, destination: string) => Promise<void>),
  readFileReplacement: undefined as undefined | { path: string; bytes: Buffer; reads: number },
  opened: [] as string[],
  reads: 0,
  peakReads: 0,
  copies: 0,
  peakCopies: 0,
  stats: 0,
  peakStats: 0,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  const trackStat = async <T>(work: () => Promise<T>): Promise<T> => {
    io.stats += 1; io.peakStats = Math.max(io.peakStats, io.stats);
    try { return await work(); } finally { io.stats -= 1; }
  };
  const trackedLstat = ((...args: Parameters<typeof fs.lstat>) => trackStat(async () => {
    await io.beforeLstat?.(String(args[0]));
    return await fs.lstat(...args);
  })) as typeof fs.lstat;
  return {
    ...fs,
    lstat: trackedLstat,
    readFile: async (...args: Parameters<typeof fs.readFile>) => {
      if (String(args[0]) === io.readFileReplacement?.path) {
        io.readFileReplacement.reads += 1;
        return io.readFileReplacement.bytes;
      }
      return await fs.readFile(...args);
    },
    rename: async (...args: Parameters<typeof fs.rename>) => {
      await io.beforeRename?.(String(args[0]), String(args[1]));
      return await fs.rename(...args);
    },
    cp: async (...args: Parameters<typeof fs.cp>) => {
      io.copies += 1;
      io.peakCopies = Math.max(io.peakCopies, io.copies);
      try {
        await io.beforeCopy?.(String(args[0]));
        return await fs.cp(...args);
      } finally { io.copies -= 1; }
    },
    open: async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args);
      io.opened.push(String(args[0]));
      io.reads += 1;
      io.peakReads = Math.max(io.peakReads, io.reads);
      const read = handle.readFile.bind(handle);
      handle.readFile = ((...readArgs: Parameters<typeof handle.readFile>) => (async () => {
        await io.beforeRead?.(String(args[0]));
        return await read(...readArgs);
      })()) as typeof handle.readFile;
      const stat = handle.stat.bind(handle);
      handle.stat = ((...args: Parameters<typeof handle.stat>) => trackStat(() => stat(...args))) as typeof handle.stat;
      const close = handle.close.bind(handle);
      handle.close = async () => { try { await close(); } finally { io.reads -= 1; } };
      return handle;
    },
  };
});

const roots: string[] = [];
const TEST_PROCESS_INCARNATION: ProcessIncarnation = {
  schema: "mono-agent.process-incarnation.v1",
  bootSessionId: "boot-current",
  processStartId: "start-current",
};

async function ensureManagedBackgroundRuntime(
  input: Parameters<typeof ensureManagedBackgroundRuntimeImpl>[0],
  deps?: Parameters<typeof ensureManagedBackgroundRuntimeImpl>[1],
) {
  if (deps !== undefined) return ensureManagedBackgroundRuntimeImpl(input, deps);
  let now = Date.now();
  const defaults = defaultManagedBackgroundRuntimeDeps();
  return ensureManagedBackgroundRuntimeImpl(input, {
    ...defaults,
    now: () => now,
    sleep: async (ms) => { now += ms; },
  });
}

function incarnation(bootSessionId: string, processStartId: string): ProcessIncarnation {
  return { schema: "mono-agent.process-incarnation.v1", bootSessionId, processStartId };
}

afterEach(async () => {
  io.beforeCopy = undefined;
  io.beforeLstat = undefined;
  io.beforeRead = undefined;
  io.beforeRename = undefined;
  io.readFileReplacement = undefined;
  io.opened = [];
  io.peakReads = 0;
  io.peakCopies = 0;
  io.peakStats = 0;
  expect(io.stats).toBe(0);
  expect(io.reads).toBe(0);
  expect(io.copies).toBe(0);
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

it("inspects source version and CLI digest without executing source bytes", async () => {
  const source = await fixturePackage("1.2.3");
  await expect(inspectManagedRuntimeSourceIdentity(source.cliPath)).resolves.toEqual({
    packageVersion: "1.2.3",
    cliSha256: createHash("sha256").update(source.bytes).digest("hex"),
  });
});

describe("deduplicateSourceReuseProofLinks", () => {
  const link = {
    path: "/fictional/node_modules/fixture-shared",
    logicalPath: "fixture-shared",
    proof: {
      path: "fixture-shared", type: "directory" as const,
      dev: "1", ino: "2", nlink: "1", mode: "16877", size: "64", mtimeNs: "3", ctimeNs: "4",
    },
  };

  it("collapses identical records without changing their order", () => {
    const other = { ...link, path: "/fictional/node_modules/fixture-other" };
    expect(deduplicateSourceReuseProofLinks([link, other, { ...link, proof: { ...link.proof } }]))
      .toEqual([link, other]);
  });

  it.each([
    { ...link, logicalPath: "fixture-other" },
    { ...link, proof: { ...link.proof, ino: "9" } },
  ])("throws rather than choosing a conflicting record: %j", (conflict) => {
    expect(() => deduplicateSourceReuseProofLinks([link, conflict]))
      .toThrow(/Conflicting managed runtime source link proofs.*reinstall before starting/u);
  });
});

async function fixturePackage(version = "9.8.7"): Promise<{ root: string; cliPath: string; bytes: string }> {
  const root = await mkdtemp(join(tmpdir(), "mono-agent-runtime-source-"));
  roots.push(root);
  const cliPath = join(root, "dist", "cli.js");
  const bytes = "#!/usr/bin/env node\nconsole.log('managed fixture');\n";
  await mkdir(dirname(cliPath), { recursive: true });
  await writeFile(cliPath, bytes, "utf8");
  await writeFile(
    join(root, "dist", "launchd-maintenance-entry.js"),
    "#!/usr/bin/env node\nexport const maintenanceFixture = true;\n",
    "utf8",
  );
  await writeFile(join(root, "package.json"), `${JSON.stringify({
    name: "@mono-agent/app",
    version,
    type: "module",
    bin: { "mono-agent": "./dist/cli.js" },
    files: ["dist"],
  })}\n`, "utf8");
  return { root, cliPath, bytes };
}

async function workspaceFixture(): Promise<{
  root: string;
  cliPath: string;
  dependencyPath: string;
  dependencyContents: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "mono-agent-runtime-workspace-"));
  roots.push(root);
  const appRoot = join(root, "packages", "app");
  const dependencyRoot = join(root, "packages", "workspace-dependency");
  const cliPath = join(appRoot, "dist", "cli.js");
  const dependencyContents = "export const preserved = 'workspace-closure-preserved';\n";
  await mkdir(dirname(cliPath), { recursive: true });
  await mkdir(dependencyRoot, { recursive: true });
  await writeFile(cliPath, "import { preserved } from '@fixture/workspace-dependency';\nconsole.log(preserved);\n", "utf8");
  await writeFile(
    join(appRoot, "dist", "launchd-maintenance-entry.js"),
    "#!/usr/bin/env node\nexport const maintenanceFixture = true;\n",
    "utf8",
  );
  await writeFile(join(appRoot, "package.json"), `${JSON.stringify({
    name: "@mono-agent/app",
    version: "9.8.7",
    type: "module",
    dependencies: { "@fixture/workspace-dependency": "workspace:1.0.0" },
  })}\n`, "utf8");
  await writeFile(join(dependencyRoot, "package.json"), `${JSON.stringify({
    name: "@fixture/workspace-dependency",
    version: "1.0.0",
    type: "module",
    exports: "./index.js",
  })}\n`, "utf8");
  const dependencyPath = join(dependencyRoot, "index.js");
  await writeFile(dependencyPath, dependencyContents, "utf8");
  const dependencyLink = join(appRoot, "node_modules", "@fixture", "workspace-dependency");
  await mkdir(dirname(dependencyLink), { recursive: true });
  await symlink(dependencyRoot, dependencyLink, "dir");
  return { root, cliPath, dependencyPath, dependencyContents };
}

async function hoistedPackageFixture(): Promise<{ cliPath: string; sharedPath: string }> {
  const source = await fixturePackage();
  const modules = join(source.root, "node_modules");
  await writeFile(join(source.root, "package.json"), JSON.stringify({
    name: "@mono-agent/app",
    version: "9.8.7",
    type: "module",
    dependencies: { "fixture-left": "1.0.0", "fixture-right": "1.0.0" },
  }));
  for (const name of ["fixture-left", "fixture-right", "fixture-shared"]) {
    const packageRoot = join(modules, name);
    await mkdir(packageRoot, { recursive: true });
    await writeFile(join(packageRoot, "package.json"), JSON.stringify({
      name,
      version: "1.0.0",
      type: "module",
      exports: "./index.js",
      ...(name === "fixture-shared" ? {} : { dependencies: { "fixture-shared": "1.0.0" } }),
    }));
    await writeFile(join(packageRoot, "index.js"), name === "fixture-shared"
      ? "export const shared = 'hoisted';\n"
      : "export { shared } from 'fixture-shared';\n");
  }
  await writeFile(source.cliPath,
    "import { shared as left } from 'fixture-left';\n" +
    "import { shared as right } from 'fixture-right';\nconsole.log(left, right);\n");
  return { cliPath: source.cliPath, sharedPath: await realpath(join(modules, "fixture-shared")) };
}

async function additionalPackageFixture(packageName = "@fixture/configured-plugin"): Promise<{
  root: string;
  entryPath: string;
  contents: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "mono-agent-runtime-plugin-"));
  roots.push(root);
  const entryPath = join(root, "dist", "index.js");
  const contents = "export const configuredPlugin = 'durable-plugin';\n";
  await mkdir(dirname(entryPath), { recursive: true });
  await writeFile(entryPath, contents, "utf8");
  await writeFile(join(root, "package.json"), `${JSON.stringify({
    name: packageName,
    version: "9.8.7",
    type: "module",
    exports: "./dist/index.js",
  })}\n`, "utf8");
  return { root, entryPath, contents };
}

async function homeFixture(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "mono-agent-runtime-home-"));
  roots.push(home);
  return home;
}

describe("ensureManagedBackgroundRuntime", () => {
  it.each(["fixture-self", "@fixture/self"])("resolves %s from an unnamed nested package scope in the installed closure", async (name) => {
    const source = await fixturePackage();
    const dependencyRoot = join(source.root, "node_modules", ...name.split("/"));
    await mkdir(join(dependencyRoot, "esm"), { recursive: true });
    await writeFile(join(source.root, "package.json"), JSON.stringify({
      name: "@mono-agent/app", version: "9.8.7", type: "module", dependencies: { [name]: "1.0.0" },
    }));
    await writeFile(join(dependencyRoot, "package.json"), JSON.stringify({
      name, version: "1.0.0", type: "module", exports: { ".": "./esm/index.js", "./value": "./value.js" },
    }));
    // Like dual CJS/ESM packages, the nested scope has no name: Node cannot use
    // package self-resolution and must find the package via node_modules lookup.
    await writeFile(join(dependencyRoot, "esm", "package.json"), '{"type":"module"}');
    await writeFile(join(dependencyRoot, "esm", "index.js"), `export { value } from '${name}/value';\n`);
    await writeFile(join(dependencyRoot, "value.js"), "export const value = 'self-reference-resolved';\n");
    await writeFile(source.cliPath, `import { value } from '${name}'; console.log(value);\n`);
    const homeDir = await homeFixture();
    const input = { currentCliPath: source.cliPath, nodePath: process.execPath, homeDir };
    const runtime = await ensureManagedBackgroundRuntime(input);
    expect(execFileSync(process.execPath, [runtime.cliPath], { encoding: "utf8" }).trim())
      .toBe("self-reference-resolved");

    const installedApp = await realpath(dirname(dirname(runtime.cliPath)));
    const installedDependency = await realpath(join(installedApp, "node_modules", ...name.split("/")));
    const selfLink = join(installedDependency, "node_modules", ...name.split("/"));
    expect(await realpath(selfLink)).toBe(installedDependency);
    expect(await realpath(join(installedApp, "node_modules", "@mono-agent", "app"))).toBe(installedApp);
    const manifest = JSON.parse(await readFile(join(runtime.installRoot, ".mono-agent-closure.json"), "utf8"));
    expect(manifest.entries).toContainEqual(expect.objectContaining({
      path: relative(await realpath(runtime.installRoot), selfLink).split(sep).join("/"),
      type: "symlink", target: name.startsWith("@") ? "../.." : "..",
    }));
    // Full attestation and warm reuse both terminate despite the directory cycle.
    await expect(attestManagedBackgroundRuntime({ currentCliPath: source.cliPath,
      runtimeCliPath: runtime.cliPath, homeDir })).resolves.toBeDefined();
    expect((await ensureManagedBackgroundRuntime(input)).verificationMode).toBe("fast-reuse");
    // A missing expected self-link is not accepted by either verification path.
    await rm(selfLink);
    await expect(attestManagedBackgroundRuntime({ currentCliPath: source.cliPath,
      runtimeCliPath: runtime.cliPath, homeDir })).rejects.toThrow();
    const repaired = await ensureManagedBackgroundRuntime(input);
    expect(repaired.verificationMode).toBe("repaired");
    expect(execFileSync(process.execPath, [repaired.cliPath], { encoding: "utf8" }).trim())
      .toBe("self-reference-resolved");
  });

  it("preserves an explicit same-name dependency instead of overwriting it with a self-link", async () => {
    const source = await fixturePackage();
    const current = join(source.root, "node_modules", "fixture-self");
    const older = join(current, "node_modules", "fixture-self");
    await mkdir(older, { recursive: true });
    await writeFile(join(source.root, "package.json"), JSON.stringify({
      name: "@mono-agent/app", version: "9.8.7", type: "module", dependencies: { "fixture-self": "2.0.0" },
    }));
    await writeFile(join(current, "package.json"), JSON.stringify({
      name: "fixture-self", version: "2.0.0", type: "module", main: "index.js",
      dependencies: { "fixture-self": "1.0.0" },
    }));
    await writeFile(join(current, "index.js"), "export { value } from 'fixture-self';\n");
    await writeFile(join(older, "package.json"), JSON.stringify({
      name: "fixture-self", version: "1.0.0", type: "module", main: "index.js",
    }));
    await writeFile(join(older, "index.js"), "export const value = 'older-dependency';\n");
    await writeFile(source.cliPath, "import { value } from 'fixture-self'; console.log(value);\n");
    const runtime = await ensureManagedBackgroundRuntime({ currentCliPath: source.cliPath,
      nodePath: process.execPath, homeDir: await homeFixture() });
    expect(execFileSync(process.execPath, [runtime.cliPath], { encoding: "utf8" }).trim()).toBe("older-dependency");
  });

  it("validates renamed package paths and leaves an older version directory untouched", async () => {
    const source = await fixturePackage("9.8.7");
    const homeDir = await homeFixture();
    const oldRoot = join(homeDir, ".mono-agent", "runtimes", "agent-app", "1.2.3", "old-abi", "old-closure");
    await mkdir(oldRoot, { recursive: true, mode: 0o700 });
    const oldMarker = '{"packageName":"@mono-agent/agent-app","packageVersion":"1.2.3"}\n';
    await writeFile(join(oldRoot, ".mono-agent-runtime.json"), oldMarker);
    io.opened = [];
    const runtime = await ensureManagedBackgroundRuntime({ currentCliPath: source.cliPath, nodePath: process.execPath, homeDir });
    expect(runtime.cliPath).toBe(join(runtime.installRoot, "node_modules", "@mono-agent", "app", "dist", "cli.js"));
    const marker = JSON.parse(await readFile(join(runtime.installRoot, ".mono-agent-runtime.json"), "utf8"));
    expect(marker.packageName).toBe("@mono-agent/agent-app"); // stable persisted discriminator
    const manifest = JSON.parse(await readFile(join(dirname(dirname(runtime.cliPath)), "package.json"), "utf8"));
    expect(manifest.name).toBe("@mono-agent/app");
    await expect(attestManagedBackgroundRuntime({ currentCliPath: source.cliPath, runtimeCliPath: runtime.cliPath, homeDir }))
      .resolves.toBeDefined();
    expect(io.opened.some((path) => path.startsWith(oldRoot))).toBe(false);
    expect(await readFile(join(oldRoot, ".mono-agent-runtime.json"), "utf8")).toBe(oldMarker);
  });

  it("reuses freshly hashed source entries only within the default preparation invocation", async () => {
    const source = await fixturePackage();
    const asset = join(source.root, "dist", "asset.txt");
    await writeFile(asset, "freshly hashed source bytes");
    const canonicalAsset = await realpath(asset);
    const homeDir = await homeFixture();
    const first = await ensureManagedBackgroundRuntime({ currentCliPath: source.cliPath, nodePath: process.execPath, homeDir });
    expect(io.opened.filter((path) => path === canonicalAsset)).toHaveLength(1);
    io.opened = [];
    const defaults = defaultManagedBackgroundRuntimeDeps();
    const custom = fakeInstallerDeps((input) => defaults.installPackage(input));
    await ensureManagedBackgroundRuntime({ currentCliPath: source.cliPath, nodePath: process.execPath,
      homeDir: await homeFixture() }, custom);
    expect(io.opened.filter((path) => path === canonicalAsset)).toHaveLength(5);
    io.opened = [];
    await attestManagedBackgroundRuntime({ currentCliPath: source.cliPath,
      runtimeCliPath: first.cliPath, homeDir });
    expect(io.opened.filter((path) => path === canonicalAsset)).toHaveLength(2);
  });

  it("bounds descriptor reads across nested directories and copies across packages", async () => {
    const source = await workspaceFixture();
    const root = dirname(dirname(source.cliPath));
    for (let dir = 0; dir < 8; dir += 1) {
      await mkdir(join(root, "dist", `nested-${dir}`));
      await Promise.all(Array.from({ length: 24 }, (_, index) =>
        writeFile(join(root, "dist", `nested-${dir}`, `file-${index}.txt`), "bounded bytes")));
    }
    const runtime = await ensureManagedBackgroundRuntime({ currentCliPath: source.cliPath, nodePath: process.execPath,
      homeDir: await homeFixture() });
    expect(io.peakReads).toBeGreaterThan(1);
    expect(io.peakReads).toBeLessThanOrEqual(16);
    expect(io.peakCopies).toBe(2);
    expect(io.peakStats).toBeGreaterThan(1);
    expect(io.peakStats).toBeLessThanOrEqual(64);
    const manifest = JSON.parse(await readFile(join(runtime.installRoot, ".mono-agent-closure.json"), "utf8"));
    const paths = manifest.entries.map((entry: { path: string }) => entry.path);
    expect(paths).toEqual([...paths].sort());
  });

  it("shares global I/O permits between concurrent preparations while isolating progress owners", async () => {
    const sources = [await workspaceFixture(), await fixturePackage()];
    const homes = [await homeFixture(), await homeFixture()];
    const progress: ManagedRuntimeProgress[][] = [[], []];
    for (const source of sources) {
      const root = dirname(dirname(source.cliPath));
      for (let dir = 0; dir < 4; dir += 1) {
        const directory = join(root, "dist", `concurrent-${dir}`);
        await mkdir(directory);
        await Promise.all(Array.from({ length: 24 }, (_, index) =>
          writeFile(join(directory, `asset-${index}.txt`), "concurrent bounded bytes")));
      }
    }
    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => { resolve = done; });
      return { promise, resolve };
    };
    const statsReached = deferred();
    const releaseStats = deferred();
    const readsReached = deferred();
    const releaseReads = deferred();
    let blockedStats = 0;
    let blockedReads = 0;
    io.beforeLstat = async (path) => {
      if (!path.includes("/concurrent-") || !path.endsWith(".txt")) return;
      blockedStats += 1;
      if (blockedStats === 64) statsReached.resolve();
      await releaseStats.promise;
    };
    io.beforeRead = async (path) => {
      if (!path.includes("/concurrent-") || !path.endsWith(".txt")) return;
      blockedReads += 1;
      if (blockedReads === 16) readsReached.resolve();
      await releaseReads.promise;
    };
    const preparations = sources.map((source, index) => ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath, nodePath: process.execPath, homeDir: homes[index]!,
      onProgress: (event) => progress[index]!.push(event),
    }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Concurrent preparation did not reach the I/O barriers.")), 10_000);
    });
    try {
      await Promise.race([statsReached.promise, timeout]);
      expect(io.stats).toBe(64);
      expect(io.peakStats).toBe(64);
      io.beforeLstat = undefined;
      releaseStats.resolve();
      await Promise.race([readsReached.promise, timeout]);
      expect(io.reads).toBe(16);
      expect(io.peakReads).toBe(16);
      io.beforeRead = undefined;
      releaseReads.resolve();
      const runtimes = await Promise.all(preparations);
      expect(runtimes.map((runtime) => runtime.verificationMode)).toEqual(["installed", "installed"]);
      // The barriers above isolate limiter-owned work. Later lock/marker I/O
      // also passes through this filesystem mock, outside the traversal pools.
      for (const [index, events] of progress.entries()) {
        expect(events.filter((event) => event.phase === "copy").map((event) => event.total))
          .toEqual([index === 0 ? 2 : 1]);
        expect(events.at(-1)?.phase).toBe("ready");
        expect(events.some((event) => event.phase === "waiting")).toBe(false);
        expect(JSON.stringify(events)).not.toContain(homes[1 - index]);
      }
    } finally {
      clearTimeout(timer);
      io.beforeLstat = undefined;
      io.beforeRead = undefined;
      releaseStats.resolve();
      releaseReads.resolve();
      await Promise.allSettled(preparations);
    }
  });

  it.each(["same-size overwrite", "same-size replacement"])("rejects %s after cached source validation", async (mutation) => {
    const source = await fixturePackage();
    const asset = join(source.root, "dist", "asset.txt");
    await writeFile(asset, "original");
    io.beforeCopy = async () => {
      io.beforeCopy = undefined;
      if (mutation === "same-size replacement") {
        await writeFile(asset + ".replacement", "modified");
        await rename(asset + ".replacement", asset);
      } else await writeFile(asset, "modified");
    };
    await expect(ensureManagedBackgroundRuntime({ currentCliPath: source.cliPath, nodePath: process.execPath,
      homeDir: await homeFixture() })).rejects.toThrow(/changed while it was copied/);
  });

  it("re-resolves newly shadowing dependencies even when cached package bytes and old links are unchanged", async () => {
    const source = await workspaceFixture();
    const appRoot = dirname(dirname(source.cliPath));
    const outerScope = join(source.root, "node_modules", "@fixture");
    await mkdir(outerScope, { recursive: true });
    await rename(join(appRoot, "node_modules", "@fixture", "workspace-dependency"), join(outerScope, "workspace-dependency"));
    const shadow = join(appRoot, "node_modules", "@fixture", "workspace-dependency");
    io.beforeCopy = async () => {
      io.beforeCopy = undefined;
      await mkdir(shadow);
      await writeFile(join(shadow, "package.json"), await readFile(join(dirname(source.dependencyPath), "package.json")));
      await writeFile(join(shadow, "index.js"), "export const preserved = 'shadowed';\n");
    };
    await expect(ensureManagedBackgroundRuntime({ currentCliPath: source.cliPath, nodePath: process.execPath,
      homeDir: await homeFixture() })).rejects.toThrow(/closure changed while it was staged/);
  });

  it("rejects dependency retargeting after source-content cache reuse", async () => {
    const source = await workspaceFixture();
    const replacement = await additionalPackageFixture("@fixture/workspace-dependency");
    const appRoot = dirname(dirname(source.cliPath));
    const linkPath = join(appRoot, "node_modules", "@fixture", "workspace-dependency");
    io.beforeCopy = async () => {
      io.beforeCopy = undefined;
      await rm(linkPath);
      await symlink(replacement.root, linkPath, "dir");
    };
    await expect(ensureManagedBackgroundRuntime({ currentCliPath: source.cliPath, nodePath: process.execPath,
      homeDir: await homeFixture() })).rejects.toThrow(/closure changed while it was staged/);
  });

  it("settles every started copy before rejecting and removing staging", async () => {
    const source = await workspaceFixture();
    const appRoot = dirname(dirname(source.cliPath));
    const canonicalAppRoot = await realpath(appRoot);
    let finished = false;
    io.beforeCopy = async (path) => {
      if (path !== canonicalAppRoot) throw new Error("fixture copy failure");
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 30));
      finished = true;
    };
    const homeDir = await homeFixture();
    await expect(ensureManagedBackgroundRuntime({ currentCliPath: source.cliPath, nodePath: process.execPath,
      homeDir })).rejects.toThrow("fixture copy failure");
    expect(finished).toBe(true);
    expect((await recursiveNames(homeDir)).some((name) => name.includes(".staging-"))).toBe(false);
  });

  it("reports path-free phases, throttled real work, and prompt warm reuse", async () => {
    const source = await fixturePackage();
    await Promise.all(Array.from({ length: 160 }, (_, index) =>
      writeFile(join(source.root, "dist", `asset-${index}.txt`), "progress fixture")));
    const homeDir = await homeFixture();
    const progress: ManagedRuntimeProgress[] = [];
    let now = 1_000_000;
    const deps = { ...defaultManagedBackgroundRuntimeDeps(), now: () => now += 1,
      sleep: async (ms: number) => { now += ms; } };
    const input = { currentCliPath: source.cliPath, nodePath: process.execPath, homeDir,
      onProgress: (event: ManagedRuntimeProgress) => progress.push(event) };
    await ensureManagedBackgroundRuntime(input, deps);
    expect(progress.map((event) => event.phase)).toEqual(expect.arrayContaining([
      "reuse", "source", "copy", "staged-verification", "promotion", "proof-publication", "final-verification", "ready",
    ]));
    for (let index = 1; index < progress.length; index += 1) {
      const current = progress[index]!;
      const prior = progress[index - 1]!;
      if (current.phase === prior.phase) expect(current.elapsedMs - prior.elapsedMs).toBeGreaterThanOrEqual(5_000);
    }
    expect(JSON.stringify(progress)).not.toContain(source.root);
    expect(JSON.stringify(progress)).not.toContain(homeDir);
    progress.length = 0;
    await expect(ensureManagedBackgroundRuntime(input, deps)).resolves.toMatchObject({ verificationMode: "fast-reuse" });
    expect([...new Set(progress.map((event) => event.phase))]).toEqual(["reuse", "ready"]);
  });

  it("settles work and removes staging when the progress consumer aborts staged verification", async () => {
    const source = await workspaceFixture();
    const homeDir = await homeFixture();
    await expect(ensureManagedBackgroundRuntime({ currentCliPath: source.cliPath, nodePath: process.execPath, homeDir,
      onProgress: (event) => { if (event.phase === "staged-verification") throw new Error("fixture progress abort"); },
    })).rejects.toThrow("fixture progress abort");
    expect((await recursiveNames(homeDir)).some((name) => name.includes(".staging-"))).toBe(false);
  });

  it("surfaces a progress observer failure without poisoning warm verification", async () => {
    const source = await fixturePackage();
    const homeDir = await homeFixture();
    const input = { currentCliPath: source.cliPath, nodePath: process.execPath, homeDir };
    const runtime = await ensureManagedBackgroundRuntime(input);
    const markerPath = join(runtime.installRoot, ".mono-agent-runtime.json");
    const marker = await readFile(markerPath, "utf8");
    io.opened = [];
    let now = Date.now();
    let failures = 0;
    await expect(ensureManagedBackgroundRuntime({ ...input, onProgress: (event) => {
      if (event.phase === "reuse" && event.completed > 0) {
        failures += 1;
        throw new Error("fixture observer failure");
      }
    } }, { ...defaultManagedBackgroundRuntimeDeps(), now: () => now += 1_000 }))
      .rejects.toThrow("fixture observer failure");
    expect(failures).toBe(1);
    expect(io.opened).not.toContain(await realpath(source.cliPath));
    expect(await readFile(markerPath, "utf8")).toBe(marker);
    expect((await recursiveNames(homeDir)).some((name) => name.includes(".staging-"))).toBe(false);
    await expect(ensureManagedBackgroundRuntime(input)).resolves.toMatchObject({ verificationMode: "fast-reuse" });
  });

  it("sweeps at most two same-closure private staging trees while retaining other closures and quarantine", async () => {
    const source = await fixturePackage();
    const homeDir = await homeFixture();
    const input = { currentCliPath: source.cliPath, nodePath: process.execPath, homeDir };
    const first = await ensureManagedBackgroundRuntime(input);
    const parent = dirname(first.installRoot);
    const prefix = `.${basename(first.installRoot)}.staging-`;
    const stages = ["a", "b", "c"].map((name) => join(parent, prefix + name));
    await cp(first.installRoot, stages[0]!, { recursive: true });
    await mkdir(stages[1]!, { mode: 0o700 });
    await mkdir(stages[2]!, { mode: 0o700 });
    const other = join(parent, ".other-closure.staging-a");
    await mkdir(other, { mode: 0o700 });
    const history = join(parent, "quarantine", "retained-history");
    await mkdir(history, { recursive: true, mode: 0o700 });
    await writeFile(join(history, "retained.txt"), "retained");
    await writeFile(join(first.installRoot, ".mono-agent-runtime.json"), "{}\n");
    const runtime = await ensureManagedBackgroundRuntime(input);
    expect(runtime.verificationMode).toBe("repaired");
    await expect(lstat(stages[0]!)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(stages[1]!)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await lstat(stages[2]!)).isDirectory()).toBe(true);
    expect((await lstat(other)).isDirectory()).toBe(true);
    expect(await readFile(join(history, "retained.txt"), "utf8")).toBe("retained");
    expect(await readFile(runtime.cliPath, "utf8")).toBe(source.bytes);
  });

  it("leaves unsafe staging roots and symlink targets untouched with a bounded warning", async () => {
    const source = await fixturePackage();
    const homeDir = await homeFixture();
    const progress: ManagedRuntimeProgress[] = [];
    const input = { currentCliPath: source.cliPath, nodePath: process.execPath, homeDir,
      onProgress: (event: ManagedRuntimeProgress) => progress.push(event) };
    const first = await ensureManagedBackgroundRuntime(input);
    const prefix = join(dirname(first.installRoot), `.${basename(first.installRoot)}.staging-`);
    const outside = await homeFixture();
    await writeFile(join(outside, "keep.txt"), "keep");
    await symlink(outside, prefix + "a");
    await mkdir(prefix + "b", { mode: 0o700 });
    await chmod(prefix + "b", 0o777);
    const failed = prefix + "0-failed";
    await mkdir(failed, { mode: 0o700 });
    io.beforeLstat = async (path) => { if (path === failed) throw new Error("fixture inaccessible candidate"); };
    const removable = ["c", "d", "e"].map((suffix) => prefix + suffix);
    await Promise.all(removable.map((path) => mkdir(path, { mode: 0o700 })));
    await writeFile(join(first.installRoot, ".mono-agent-runtime.json"), "{}\n");
    await ensureManagedBackgroundRuntime(input);
    expect((await lstat(prefix + "a")).isSymbolicLink()).toBe(true);
    expect((await lstat(prefix + "b")).isDirectory()).toBe(true);
    expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("keep");
    expect(progress.filter((event) => event.warning === "unsafe-staging")).toHaveLength(1);
    expect(progress.filter((event) => event.warning === "staging-cleanup-failed")).toHaveLength(1);
    io.beforeLstat = undefined;
    expect((await lstat(failed)).isDirectory()).toBe(true);
    await expect(lstat(removable[0]!)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(removable[1]!)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await lstat(removable[2]!)).isDirectory()).toBe(true);
    const cleanup = progress.filter((event) => event.phase === "cleanup");
    expect(Math.max(...cleanup.map((event) => event.completed))).toBe(2);
    for (const event of cleanup) expect(event.completed).toBeLessThanOrEqual(event.total!);
  });

  it("retains an unknown replacement across staging cleanup rename", async () => {
    const source = await fixturePackage();
    const homeDir = await homeFixture();
    const progress: ManagedRuntimeProgress[] = [];
    const input = { currentCliPath: source.cliPath, nodePath: process.execPath, homeDir,
      onProgress: (event: ManagedRuntimeProgress) => progress.push(event) };
    const first = await ensureManagedBackgroundRuntime(input);
    const stage = join(dirname(first.installRoot), `.${basename(first.installRoot)}.staging-abandoned`);
    await mkdir(stage, { mode: 0o700 });
    await writeFile(join(stage, "original.txt"), "original");
    await writeFile(join(first.installRoot, ".mono-agent-runtime.json"), "{}\n");
    io.beforeRename = async (from, to) => {
      if (!to.includes(".retained-") || basename(to) !== "abandoned") return;
      io.beforeRename = undefined;
      await rename(from, from + "-retained");
      await mkdir(from, { mode: 0o700 });
      await writeFile(join(from, "replacement.txt"), "unknown replacement");
    };
    await ensureManagedBackgroundRuntime(input);
    expect(await readFile(join(stage + "-retained", "original.txt"), "utf8")).toBe("original");
    const container = (await readdir(dirname(first.installRoot))).find((name) => name.includes(".retained-"));
    expect(container).toBeDefined();
    expect(await readFile(join(dirname(first.installRoot), container!, "abandoned", "replacement.txt"), "utf8"))
      .toBe("unknown replacement");
    expect(progress.some((event) => event.warning === "staging-changed")).toBe(true);
    // Force another locked preparation, not the early fast-reuse return.
    await writeFile(join(first.installRoot, ".mono-agent-runtime.json"), "{}\n");
    await ensureManagedBackgroundRuntime(input);
    expect(await readFile(join(dirname(first.installRoot), container!, "abandoned", "replacement.txt"), "utf8"))
      .toBe("unknown replacement");
  });

  it("preserves abandoned staging that contains the executing repair source", async () => {
    const source = await fixturePackage();
    const homeDir = await homeFixture();
    const first = await ensureManagedBackgroundRuntime({ currentCliPath: source.cliPath, nodePath: process.execPath, homeDir });
    const stage = join(dirname(first.installRoot), `.${basename(first.installRoot)}.staging-source`);
    await mkdir(stage, { mode: 0o700 });
    const packageSource = join(stage, "package");
    await rename(source.root, packageSource);
    const eligible = ["zz-a", "zz-b"].map((suffix) =>
      join(dirname(first.installRoot), `.${basename(first.installRoot)}.staging-${suffix}`));
    await Promise.all(eligible.map((path) => mkdir(path, { mode: 0o700 })));
    await writeFile(join(first.installRoot, ".mono-agent-runtime.json"), "{}\n");
    const repaired = await ensureManagedBackgroundRuntime({ currentCliPath: join(packageSource, "dist", "cli.js"),
      nodePath: process.execPath, homeDir });
    expect(repaired.verificationMode).toBe("repaired");
    expect(await readFile(join(packageSource, "dist", "cli.js"), "utf8")).toBe(source.bytes);
    for (const path of eligible) await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("copies an exact local package into a private immutable runtime that survives source deletion", async () => {
    const source = await fixturePackage();
    const homeDir = await homeFixture();

    const runtime = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    }, fakeInstallerDeps(async (input) => {
      await materializeInstalledPackage(input, await readFile(source.cliPath));
    }));

    expect(runtime.installRoot).toContain(join(homeDir, ".mono-agent", "runtimes", "agent-app", "9.8.7"));
    expect(runtime.cliPath).not.toContain(source.root);
    const packageRoot = dirname(dirname(runtime.cliPath));
    expect((await lstat(packageRoot)).isSymbolicLink()).toBe(false);
    expect((await lstat(runtime.installRoot)).mode & 0o077).toBe(0);
    const lock = JSON.parse(await readFile(join(runtime.installRoot, "package-lock.json"), "utf8")) as {
      packages: Record<string, { version?: string }>;
    };
    expect(Object.entries(lock.packages).some(([path, value]) =>
      path.endsWith("node_modules/@mono-agent/app") && value.version === "9.8.7")).toBe(true);

    await rm(source.root, { recursive: true, force: true });
    expect(await readFile(runtime.cliPath, "utf8")).toBe(source.bytes);
  }, 30_000);

  it("publishes a post-promotion launch boundary and waits past its whole-second precision", async () => {
    const source = await fixturePackage();
    const homeDir = await homeFixture();
    let now = 10_000;
    const deps: ManagedBackgroundRuntimeDeps = {
      now: () => now,
      sleep: async (ms) => { now += ms; },
      randomId: () => "launch-boundary",
      installPackage: async (input) => {
        await materializeInstalledPackage(input, await readFile(source.cliPath));
      },
      currentProcessIncarnation: async () => TEST_PROCESS_INCARNATION,
      isSameProcessIncarnation: () => true,
    };

    const runtime = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    }, deps);
    const marker = JSON.parse(await readFile(join(runtime.installRoot, ".mono-agent-runtime.json"), "utf8")) as {
      installedAt: string;
    };

    expect(marker.installedAt).toBe("1970-01-01T00:00:10.000Z");
    expect(now).toBe(11_000);
  });

  it("publishes a path-free launch proof that verifies the exact finalized closure", async () => {
    const source = await fixturePackage();
    const homeDir = await homeFixture();
    const runtime = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    }, fakeInstallerDeps(async (input) => {
      await materializeInstalledPackage(input, await readFile(source.cliPath));
    }));

    const proofJson = Buffer.from(runtime.launchProof, "base64url").toString("utf8");
    expect(proofJson).not.toContain(homeDir);
    expect(JSON.parse(proofJson)).toMatchObject({
      schema: "mono-agent.managed-runtime-launch.v2",
      maintenanceEntrySha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
    });
    await expect(verifyManagedRuntimeLaunch({
      currentCliPath: runtime.cliPath,
      launchProof: runtime.launchProof,
      homeDir,
    })).resolves.toEqual({
      installRoot: runtime.installRoot,
      packageVersion: runtime.packageVersion,
      cliSha256: runtime.cliSha256,
      sourceClosureSha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
      nodeAbi: runtime.nodeAbi,
      provenanceDetail: expect.stringContaining(`Runtime provenance: managed closure ${runtime.cliSha256}-`),
    });
  });

  it("rejects launch proof reuse after CLI, helper entry, or manifest corruption", async () => {
    const source = await fixturePackage();
    const homeDir = await homeFixture();
    const runtime = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    }, fakeInstallerDeps(async (input) => {
      await materializeInstalledPackage(input, await readFile(source.cliPath));
    }));

    await writeFile(runtime.cliPath, "console.log('tampered');\n", "utf8");
    await expect(verifyManagedRuntimeLaunch({
      currentCliPath: runtime.cliPath,
      launchProof: runtime.launchProof,
      homeDir,
    })).rejects.toThrow(/CLI or package identity/u);

    await writeFile(runtime.cliPath, source.bytes, "utf8");
    const maintenanceEntry = join(dirname(runtime.cliPath), "launchd-maintenance-entry.js");
    const maintenanceSource = await readFile(join(source.root, "dist", "launchd-maintenance-entry.js"));
    await writeFile(maintenanceEntry, "export const tampered = true;\n", "utf8");
    await expect(verifyManagedRuntimeLaunch({
      currentCliPath: runtime.cliPath,
      launchProof: runtime.launchProof,
      homeDir,
    })).rejects.toThrow(/maintenance entry fingerprint/u);

    await writeFile(maintenanceEntry, maintenanceSource);
    await writeFile(join(runtime.installRoot, ".mono-agent-closure.json"), "{}\n", { mode: 0o600 });
    await expect(verifyManagedRuntimeLaunch({
      currentCliPath: runtime.cliPath,
      launchProof: runtime.launchProof,
      homeDir,
    })).rejects.toThrow(/closure manifest fingerprint/u);
  });

  it("rejects a managed closure root replaced by a symlink after publication", async () => {
    const source = await fixturePackage();
    const homeDir = await homeFixture();
    const runtime = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    });
    const movedRoot = `${runtime.installRoot}.moved`;
    await rename(runtime.installRoot, movedRoot);
    await symlink(movedRoot, runtime.installRoot, "dir");

    await expect(verifyManagedRuntimeLaunch({
      currentCliPath: runtime.cliPath,
      launchProof: runtime.launchProof,
      homeDir,
    })).rejects.toThrow(/not a real owner-private directory/u);
  });

  it("rejects provisional and mismatched managed runtime launch proofs", async () => {
    const source = await fixturePackage();
    const homeDir = await homeFixture();
    const runtime = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    });
    const markerPath = join(runtime.installRoot, ".mono-agent-runtime.json");
    const originalMarker = await readFile(markerPath, "utf8");
    const marker = JSON.parse(originalMarker) as Record<string, unknown>;
    await writeFile(markerPath, `${JSON.stringify({
      ...marker,
      installedAt: "1970-01-01T00:00:00.000Z",
    }, undefined, 2)}\n`, { mode: 0o600 });

    await expect(verifyManagedRuntimeLaunch({
      currentCliPath: runtime.cliPath,
      launchProof: runtime.launchProof,
      homeDir,
    })).rejects.toThrow(/provisional or malformed/u);

    await writeFile(markerPath, originalMarker, { mode: 0o600 });
    const proof = JSON.parse(Buffer.from(runtime.launchProof, "base64url").toString("utf8")) as Record<string, unknown>;
    const mismatched = Buffer.from(JSON.stringify({ ...proof, markerSha256: "b".repeat(64) }), "utf8").toString("base64url");
    await expect(verifyManagedRuntimeLaunch({
      currentCliPath: runtime.cliPath,
      launchProof: mismatched,
      homeDir,
    })).rejects.toThrow(/does not match/u);
  });

  it("materializes a real workspace-linked dependency closure without asking npm to parse workspace ranges", async () => {
    const source = await workspaceFixture();
    const homeDir = await homeFixture();

    const runtime = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    });
    await rm(source.root, { recursive: true, force: true });

    const managedPackageRoot = dirname(dirname(runtime.cliPath));
    const dependencyRoot = await realpath(join(
      managedPackageRoot,
      "node_modules",
      "@fixture",
      "workspace-dependency",
    ));
    expect(dependencyRoot.startsWith(await realpath(runtime.installRoot))).toBe(true);
    expect(await readFile(join(dependencyRoot, "index.js"), "utf8")).toBe(source.dependencyContents);
    const lock = JSON.parse(await readFile(join(runtime.installRoot, "package-lock.json"), "utf8")) as {
      packages: Record<string, { name?: string; version?: string }>;
    };
    expect(Object.values(lock.packages)).toContainEqual(expect.objectContaining({
      name: "@fixture/workspace-dependency",
      version: "1.0.0",
    }));
  });

  it("binds reuse to the current dependency bytes even when CLI bytes and package version are unchanged", async () => {
    const source = await workspaceFixture();
    const homeDir = await homeFixture();
    const first = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    });

    const updated = "export const preserved = 'updated-with-same-cli';\n";
    await writeFile(source.dependencyPath, updated, "utf8");
    const second = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    });

    expect(second.installRoot).not.toBe(first.installRoot);
    const dependencyRoot = await realpath(join(
      dirname(dirname(second.cliPath)),
      "node_modules",
      "@fixture",
      "workspace-dependency",
    ));
    expect(await readFile(join(dependencyRoot, "index.js"), "utf8")).toBe(updated);
    expect(await readFile(join(
      await realpath(join(dirname(dirname(first.cliPath)), "node_modules", "@fixture", "workspace-dependency")),
      "index.js",
    ), "utf8")).toBe(source.dependencyContents);
  });

  it("copies hardlinked source files into single-link managed closure files", async () => {
    const source = await workspaceFixture();
    const homeDir = await homeFixture();
    const externalSourceAlias = join(source.root, "external-source-alias.js");
    await link(source.dependencyPath, externalSourceAlias);

    const runtime = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    });
    const managedDependencyRoot = await realpath(join(
      dirname(dirname(runtime.cliPath)),
      "node_modules",
      "@fixture",
      "workspace-dependency",
    ));
    const managedDependencyPath = join(managedDependencyRoot, "index.js");

    expect((await lstat(source.dependencyPath)).nlink).toBe(2);
    expect((await lstat(managedDependencyPath)).nlink).toBe(1);
    expect(await readFile(managedDependencyPath, "utf8")).toBe(source.dependencyContents);
  });

  it("read-only attestation binds the canonical cached closure to the exact deploy source", async () => {
    const source = await workspaceFixture();
    const plugin = await additionalPackageFixture();
    const homeDir = await homeFixture();
    const additionalPackages = [{ packageName: "@fixture/configured-plugin", packageSource: plugin.root }];
    const runtime = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
      additionalPackages,
    });

    const first = await attestManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      runtimeCliPath: runtime.cliPath,
      homeDir,
      additionalPackages,
    });
    const second = await attestManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      runtimeCliPath: runtime.cliPath,
      homeDir,
      additionalPackages,
    });

    expect(first).toEqual(second);
    expect(first).toEqual({
      schema: "mono-agent.managed-runtime-attestation.v1",
      fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/u),
      installedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/u),
    });
  });

  it("rejects a promoted cache whose provisional marker was never finalized", async () => {
    const source = await fixturePackage();
    const homeDir = await homeFixture();
    const runtime = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    });
    const markerPath = join(runtime.installRoot, ".mono-agent-runtime.json");
    const marker = JSON.parse(await readFile(markerPath, "utf8")) as { installedAt: string };
    marker.installedAt = "1970-01-01T00:00:00.000Z";
    await writeFile(markerPath, `${JSON.stringify(marker, undefined, 2)}\n`, { encoding: "utf8", mode: 0o600 });

    await expect(attestManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      runtimeCliPath: runtime.cliPath,
      homeDir,
    })).rejects.toThrow(/marker or closure manifest is invalid/u);
  });

  it("rejects a forged cache marker and manifest when cached dependency bytes differ from source", async () => {
    const source = await workspaceFixture();
    const homeDir = await homeFixture();
    const runtime = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    });
    const runtimeDependencyRoot = await realpath(join(
      dirname(dirname(runtime.cliPath)),
      "node_modules",
      "@fixture",
      "workspace-dependency",
    ));
    const runtimeDependencyPath = join(runtimeDependencyRoot, "index.js");
    const tampered = "export const preserved = 'forged-cache';\n";
    await writeFile(runtimeDependencyPath, tampered, "utf8");

    const manifestPath = join(runtime.installRoot, ".mono-agent-closure.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
      entries: Array<{ path: string; type: string; sha256?: string }>;
    };
    const dependencyEntry = manifest.entries.find((entry) =>
      entry.type === "file" && entry.path.endsWith("workspace-dependency-1.0.0/package/index.js"));
    expect(dependencyEntry).toBeDefined();
    dependencyEntry!.sha256 = createHash("sha256").update(tampered).digest("hex");
    const manifestContents = `${JSON.stringify(manifest, undefined, 2)}\n`;
    await writeFile(manifestPath, manifestContents, { encoding: "utf8", mode: 0o600 });
    const markerPath = join(runtime.installRoot, ".mono-agent-runtime.json");
    const marker = JSON.parse(await readFile(markerPath, "utf8")) as { closureManifestSha256: string };
    marker.closureManifestSha256 = createHash("sha256").update(manifestContents).digest("hex");
    await writeFile(markerPath, `${JSON.stringify(marker, undefined, 2)}\n`, { encoding: "utf8", mode: 0o600 });

    await expect(attestManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      runtimeCliPath: runtime.cliPath,
      homeDir,
    })).rejects.toThrow(/does not match the deploy source closure/u);
  });

  it("rejects an arbitrary cache path even when it ends in the managed CLI suffix", async () => {
    const source = await fixturePackage();
    const homeDir = await homeFixture();
    await expect(attestManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      runtimeCliPath: join(homeDir, ".mono-agent", "runtimes", "attacker", "node_modules", "@mono-agent", "app", "dist", "cli.js"),
      homeDir,
    })).rejects.toThrow(/canonical execution-closure path/u);
  });

  it("rejects edit-and-restore source drift during attestation", async () => {
    const source = await workspaceFixture();
    const homeDir = await homeFixture();
    const runtime = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    });
    await expect(attestManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      runtimeCliPath: runtime.cliPath,
      homeDir,
    }, {
      afterInitialCaptures: async () => {
        await writeFile(source.dependencyPath, "export const preserved = 'transient-source';\n", "utf8");
        await writeFile(source.dependencyPath, source.dependencyContents, "utf8");
      },
    })).rejects.toThrow(/deploy source execution closure changed while it was attested/u);
  });

  it("rejects edit-and-restore cached-runtime drift during attestation", async () => {
    const source = await workspaceFixture();
    const homeDir = await homeFixture();
    const runtime = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    });
    const runtimeDependencyRoot = await realpath(join(
      dirname(dirname(runtime.cliPath)),
      "node_modules",
      "@fixture",
      "workspace-dependency",
    ));
    const runtimeDependencyPath = join(runtimeDependencyRoot, "index.js");

    await expect(attestManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      runtimeCliPath: runtime.cliPath,
      homeDir,
    }, {
      afterInitialCaptures: async () => {
        await writeFile(runtimeDependencyPath, "export const preserved = 'transient-cache';\n", "utf8");
        await writeFile(runtimeDependencyPath, source.dependencyContents, "utf8");
      },
    })).rejects.toThrow(/managed runtime execution closure changed while it was attested/u);
  });

  it("rejects a cached file changed and restored before the worker is inspected", async () => {
    const source = await workspaceFixture();
    const homeDir = await homeFixture();
    const runtime = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    });
    const runtimeDependencyRoot = await realpath(join(
      dirname(dirname(runtime.cliPath)),
      "node_modules",
      "@fixture",
      "workspace-dependency",
    ));
    const runtimeDependencyPath = join(runtimeDependencyRoot, "index.js");
    await writeFile(runtimeDependencyPath, "export const preserved = 'loaded-tamper';\n", "utf8");
    await writeFile(runtimeDependencyPath, source.dependencyContents, "utf8");

    await expect(attestManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      runtimeCliPath: runtime.cliPath,
      homeDir,
    })).rejects.toThrow(/install-time proof/u);
  });

  it("rejects a cached dependency link replaced and restored before the worker is inspected", async () => {
    const source = await workspaceFixture();
    const homeDir = await homeFixture();
    const runtime = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    });
    const dependencyLink = join(
      dirname(dirname(runtime.cliPath)),
      "node_modules",
      "@fixture",
      "workspace-dependency",
    );
    const originalTarget = await readlink(dependencyLink);
    await rm(dependencyLink);
    await symlink(originalTarget, dependencyLink, "dir");

    await expect(attestManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      runtimeCliPath: runtime.cliPath,
      homeDir,
    })).rejects.toThrow(/install-time proof/u);
  });

  it("rejects a runtime resolution directory swapped and restored before the worker is inspected", async () => {
    const source = await workspaceFixture();
    const homeDir = await homeFixture();
    const runtime = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    });
    const nodeModules = join(runtime.installRoot, "node_modules");
    const displaced = join(runtime.installRoot, ".node_modules-displaced");
    await rename(nodeModules, displaced);
    await mkdir(nodeModules);
    await rm(nodeModules, { recursive: true });
    await rename(displaced, nodeModules);

    await expect(attestManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      runtimeCliPath: runtime.cliPath,
      homeDir,
    })).rejects.toThrow(/install-time proof/u);
  });

  it("does not reuse a cached closure changed and restored after installation", async () => {
    const source = await workspaceFixture();
    const homeDir = await homeFixture();
    const first = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    });
    const runtimeDependencyRoot = await realpath(join(
      dirname(dirname(first.cliPath)),
      "node_modules",
      "@fixture",
      "workspace-dependency",
    ));
    const runtimeDependencyPath = join(runtimeDependencyRoot, "index.js");
    const before = await lstat(first.cliPath);
    await writeFile(runtimeDependencyPath, "export const preserved = 'transient-reuse';\n", "utf8");
    await writeFile(runtimeDependencyPath, source.dependencyContents, "utf8");

    const second = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    });
    const after = await lstat(second.cliPath);
    expect(second.installRoot).toBe(first.installRoot);
    expect(second.verificationMode).toBe("repaired");
    expect(after.ino).not.toBe(before.ino);
  });

  it("materializes and top-level-links config-selected additional packages", async () => {
    const source = await fixturePackage();
    const plugin = await additionalPackageFixture("@mono-agent/channel-a2a");
    const whatsapp = await additionalPackageFixture("@mono-agent/channel-whatsapp");
    const homeDir = await homeFixture();

    const runtime = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
      additionalPackages: [
        { packageName: "@mono-agent/channel-a2a", packageSource: plugin.root },
        { packageName: "@mono-agent/channel-whatsapp", packageSource: whatsapp.root },
      ],
    });
    await rm(source.root, { recursive: true, force: true });
    await rm(plugin.root, { recursive: true, force: true });
    await rm(whatsapp.root, { recursive: true, force: true });

    const linkedPlugin = join(runtime.installRoot, "node_modules", "@mono-agent", "channel-a2a");
    const pluginRoot = await realpath(linkedPlugin);
    expect(pluginRoot.startsWith(await realpath(runtime.installRoot))).toBe(true);
    expect(await readFile(join(pluginRoot, "dist", "index.js"), "utf8")).toBe(plugin.contents);
    const whatsappRoot = await realpath(join(
      runtime.installRoot,
      "node_modules",
      "@mono-agent",
      "channel-whatsapp",
    ));
    expect(whatsappRoot.startsWith(await realpath(runtime.installRoot))).toBe(true);
    expect(await readFile(join(whatsappRoot, "dist", "index.js"), "utf8")).toBe(whatsapp.contents);
    const lock = JSON.parse(await readFile(join(runtime.installRoot, "package-lock.json"), "utf8")) as {
      packages: Record<string, { link?: boolean }>;
    };
    expect(lock.packages["node_modules/@mono-agent/channel-a2a"]?.link).toBe(true);
    expect(lock.packages["node_modules/@mono-agent/channel-whatsapp"]?.link).toBe(true);
  });

  it("binds config-selected additional package bytes into runtime reuse identity", async () => {
    const source = await fixturePackage();
    const plugin = await additionalPackageFixture();
    const homeDir = await homeFixture();
    const input = {
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
      additionalPackages: [{ packageName: "@fixture/configured-plugin", packageSource: plugin.root }],
    } as const;

    const first = await ensureManagedBackgroundRuntime(input);
    const updated = "export const configuredPlugin = 'updated-plugin';\n";
    await writeFile(plugin.entryPath, updated, "utf8");
    const second = await ensureManagedBackgroundRuntime(input);

    expect(second.installRoot).not.toBe(first.installRoot);
    const secondPlugin = await realpath(join(
      second.installRoot,
      "node_modules",
      "@fixture",
      "configured-plugin",
    ));
    expect(await readFile(join(secondPlugin, "dist", "index.js"), "utf8")).toBe(updated);
  });

  it("rejects source-package symlinks that escape the copied package root", async () => {
    const source = await fixturePackage();
    const homeDir = await homeFixture();
    const outside = await mkdtemp(join(tmpdir(), "mono-agent-runtime-outside-"));
    roots.push(outside);
    const outsideFile = join(outside, "secret.txt");
    await writeFile(outsideFile, "must not be copied\n", "utf8");
    const linkPath = join(source.root, "dist", "escape.txt");
    await symlink(relative(dirname(linkPath), outsideFile), linkPath);

    await expect(ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    })).rejects.toThrow(/source symlink .* escapes its package root/u);
  });

  it("preserves a relative symlink whose target stays inside the source package", async () => {
    const source = await fixturePackage();
    const homeDir = await homeFixture();
    await symlink("cli.js", join(source.root, "dist", "cli-alias.js"));

    const runtime = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    });
    await rm(source.root, { recursive: true, force: true });

    expect(await readFile(join(dirname(runtime.cliPath), "cli-alias.js"), "utf8")).toBe(source.bytes);
  });

  it("rejects edit-and-restore source drift while an injected installer is staging", async () => {
    const source = await workspaceFixture();
    const homeDir = await homeFixture();
    const deps = fakeInstallerDeps(async (input) => {
      await materializeInstalledPackage(input, await readFile(source.cliPath));
      await writeFile(source.dependencyPath, "export const preserved = 'transient';\n", "utf8");
      await writeFile(source.dependencyPath, source.dependencyContents, "utf8");
    });

    await expect(ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    }, deps)).rejects.toThrow(/package closure changed while staging/u);
  });

  it("rejects a staged closure file hardlinked outside the private runtime", async () => {
    const source = await workspaceFixture();
    const homeDir = await homeFixture();
    const externalAlias = join(homeDir, "external-runtime-alias.js");
    const defaults = defaultManagedBackgroundRuntimeDeps();
    const deps = fakeInstallerDeps(async (input) => {
      await defaults.installPackage(input);
      const lock = JSON.parse(await readFile(join(input.stagingDir, "package-lock.json"), "utf8")) as {
        packages: Record<string, { name?: string }>;
      };
      const dependencyRoot = Object.entries(lock.packages)
        .find(([, entry]) => entry.name === "@fixture/workspace-dependency")?.[0];
      if (dependencyRoot === undefined) throw new Error("staged dependency missing from fixture lockfile");
      await link(join(input.stagingDir, ...dependencyRoot.split("/"), "index.js"), externalAlias);
    });

    await expect(ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    }, deps)).rejects.toThrow(/must not have additional hard links/u);

    expect(await readFile(externalAlias, "utf8")).toBe(source.dependencyContents);
    const abiRoot = join(homeDir, ".mono-agent", "runtimes", "agent-app", "9.8.7");
    const descendants = await recursiveNames(abiRoot);
    expect(descendants.some((name) => name.includes(".staging-"))).toBe(false);
    expect(descendants.some((name) => name === ".mono-agent-runtime.json")).toBe(false);
  });

  it("repairs a corrupted managed runtime from itself after the disposable source has gone", async () => {
    const source = await fixturePackage();
    const homeDir = await homeFixture();
    const first = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    });
    await rm(source.root, { recursive: true, force: true });
    await writeFile(join(first.installRoot, ".mono-agent-runtime.json"), "{}\n", "utf8");

    const repaired = await ensureManagedBackgroundRuntime({
      currentCliPath: first.cliPath,
      nodePath: process.execPath,
      homeDir,
    });

    expect(await readFile(repaired.cliPath, "utf8")).toBe(source.bytes);
    const quarantineRoot = join(dirname(first.installRoot), "quarantine");
    const quarantined = await readdir(quarantineRoot);
    expect(quarantined).toHaveLength(1);
    expect(await readFile(join(quarantineRoot, quarantined[0]!, ".mono-agent-runtime.json"), "utf8")).toBe("{}\n");
  });

  it("rejects and repairs a managed runtime whose copied dependency was tampered", async () => {
    const source = await workspaceFixture();
    const homeDir = await homeFixture();
    const first = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    });
    const firstPackageRoot = dirname(dirname(first.cliPath));
    const firstDependencyRoot = await realpath(join(
      firstPackageRoot,
      "node_modules",
      "@fixture",
      "workspace-dependency",
    ));
    await writeFile(join(firstDependencyRoot, "index.js"), "export const preserved = 'tampered';\n", "utf8");

    const repaired = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    });

    const repairedPackageRoot = dirname(dirname(repaired.cliPath));
    const repairedDependencyRoot = await realpath(join(
      repairedPackageRoot,
      "node_modules",
      "@fixture",
      "workspace-dependency",
    ));
    expect(await readFile(join(repairedDependencyRoot, "index.js"), "utf8")).toBe(source.dependencyContents);
    const quarantineRoot = join(dirname(first.installRoot), "quarantine");
    const quarantined = await readdir(quarantineRoot);
    expect(quarantined).toHaveLength(1);
    const quarantinedDependency = await realpath(join(
      quarantineRoot,
      quarantined[0]!,
      "node_modules",
      "@mono-agent",
      "app",
      "node_modules",
      "@fixture",
      "workspace-dependency",
    ));
    expect(await readFile(join(quarantinedDependency, "index.js"), "utf8")).toContain("tampered");
  });

  it("reuses a verified runtime without running the installer again", async () => {
    const source = await fixturePackage();
    const homeDir = await homeFixture();
    let installs = 0;
    const deps = fakeInstallerDeps(async (input) => {
      installs += 1;
      await materializeInstalledPackage(input, await readFile(source.cliPath));
    });

    const first = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    }, deps);
    const second = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    }, deps);

    expect(first.verificationMode).toBe("installed");
    expect(second).toEqual({ ...first, verificationMode: "fast-reuse" });
    expect(installs).toBe(1);
  });

  it("publishes unique link paths for a flat hoisted closure and fast-reuses it", async () => {
    const source = await hoistedPackageFixture();
    const homeDir = await homeFixture();
    const input = { currentCliPath: source.cliPath, nodePath: process.execPath, homeDir };
    const first = await ensureManagedBackgroundRuntime(input);
    const proofPath = join(dirname(first.installRoot), ".reuse-proofs", `${basename(first.installRoot)}.json`);
    const proof = JSON.parse(await readFile(proofPath, "utf8")) as {
      source: { links: { path: string }[] };
    };

    expect(first.verificationMode).toBe("installed");
    expect(proof.source.links.filter((link) => link.path === source.sharedPath)).toHaveLength(1);
    expect(new Set(proof.source.links.map((link) => link.path)).size).toBe(proof.source.links.length);
    const second = await ensureManagedBackgroundRuntime(input);
    expect(second).toEqual({ ...first, verificationMode: "fast-reuse" });
  });

  it.each([false, true])("rejects a stored duplicate link (conflicting: %s) without republishing launch identity", async (conflicting) => {
    const source = await hoistedPackageFixture();
    const homeDir = await homeFixture();
    const input = { currentCliPath: source.cliPath, nodePath: process.execPath, homeDir };
    const first = await ensureManagedBackgroundRuntime(input);
    const proofPath = join(dirname(first.installRoot), ".reuse-proofs", `${basename(first.installRoot)}.json`);
    const markerPath = join(first.installRoot, ".mono-agent-runtime.json");
    const proof = JSON.parse(await readFile(proofPath, "utf8")) as {
      source: { links: { path: string; logicalPath: string; proof: { path: string } }[] };
    };
    const original = proof.source.links.find((link) => link.path === source.sharedPath)!;
    proof.source.links.push(conflicting
      ? { ...original, logicalPath: "fixture-other", proof: { ...original.proof, path: "fixture-other" } }
      : original);
    const contents = `${JSON.stringify(proof)}\n`;
    await writeFile(proofPath, contents, { mode: 0o600 });
    const marker = JSON.parse(await readFile(markerPath, "utf8")) as Record<string, unknown>;
    marker.reuseProofSha256 = createHash("sha256").update(contents).digest("hex");
    await writeFile(markerPath, `${JSON.stringify(marker)}\n`, { mode: 0o600 });

    const markerBytes = await readFile(markerPath, "utf8");
    const recovered = await ensureManagedBackgroundRuntime(input);
    expect(recovered.installRoot).toBe(first.installRoot);
    expect(recovered.verificationMode).toBe("full-reuse");
    expect(await readFile(proofPath, "utf8")).toBe(contents);
    expect(await readFile(markerPath, "utf8")).toBe(markerBytes);
    expect((await ensureManagedBackgroundRuntime(input)).verificationMode).toBe("full-reuse");
  });

  it("preserves a finalized v4 marker and uses full verification", async () => {
    const source = await fixturePackage();
    const homeDir = await homeFixture();
    const input = { currentCliPath: source.cliPath, nodePath: process.execPath, homeDir };
    const first = await ensureManagedBackgroundRuntime(input);
    const markerPath = join(first.installRoot, ".mono-agent-runtime.json");
    const marker = JSON.parse(await readFile(markerPath, "utf8")) as Record<string, unknown>;
    const { reuseProofSha256: _removed, ...v4Marker } = marker;
    await writeFile(markerPath, `${JSON.stringify({ ...v4Marker, schema: "mono-agent.managed-runtime.v4" }, undefined, 2)}\n`, {
      mode: 0o600,
    });

    const upgraded = await ensureManagedBackgroundRuntime(input);
    const warm = await ensureManagedBackgroundRuntime(input);
    const upgradedMarker = JSON.parse(await readFile(markerPath, "utf8")) as Record<string, unknown>;

    expect(upgraded.verificationMode).toBe("full-reuse");
    expect(upgradedMarker).toEqual({ ...v4Marker, schema: "mono-agent.managed-runtime.v4" });
    expect(warm.verificationMode).toBe("full-reuse");
  });

  it("preserves finalized marker bytes and launch proof when the warm cache is tampered", async () => {
    const source = await fixturePackage();
    const homeDir = await homeFixture();
    const input = { currentCliPath: source.cliPath, nodePath: process.execPath, homeDir };
    const first = await ensureManagedBackgroundRuntime(input);
    const markerPath = join(first.installRoot, ".mono-agent-runtime.json");
    const markerBytes = await readFile(markerPath);
    const markerStats = await lstat(markerPath);
    const proofPath = join(dirname(first.installRoot), ".reuse-proofs", `${basename(first.installRoot)}.json`);
    await writeFile(proofPath, "{}\n", { mode: 0o600 });

    const recovered = await ensureManagedBackgroundRuntime(input);
    const warm = await ensureManagedBackgroundRuntime(input);

    expect(recovered.installRoot).toBe(first.installRoot);
    expect(recovered.verificationMode).toBe("full-reuse");
    expect(warm.verificationMode).toBe("full-reuse");
    expect(await readFile(markerPath)).toEqual(markerBytes);
    expect((await lstat(markerPath)).mtimeMs).toBe(markerStats.mtimeMs);
    expect(recovered.launchProof).toBe(first.launchProof);
    await expect(verifyManagedRuntimeMaintenanceEntrypoint({
      currentEntrypointPath: join(dirname(first.cliPath), "launchd-maintenance-entry.js"),
      launchProof: first.launchProof, homeDir,
    })).resolves.toBeUndefined();
    await expect(verifyManagedRuntimeLaunch({ currentCliPath: first.cliPath, launchProof: first.launchProof, homeDir })).resolves.toMatchObject({ installRoot: first.installRoot });
  });

  it("preserves the original launch proof after source edit-and-restore", async () => {
    const source = await fixturePackage();
    const homeDir = await homeFixture();
    const input = { currentCliPath: source.cliPath, nodePath: process.execPath, homeDir };
    const first = await ensureManagedBackgroundRuntime(input);
    const packageJsonPath = join(source.root, "package.json");
    const packageJson = await readFile(packageJsonPath, "utf8");
    await writeFile(packageJsonPath, `${packageJson.trimEnd()} \n`, "utf8");
    await writeFile(packageJsonPath, packageJson, "utf8");

    const recovered = await ensureManagedBackgroundRuntime(input);
    const warm = await ensureManagedBackgroundRuntime(input);

    expect(recovered.installRoot).toBe(first.installRoot);
    expect(recovered.verificationMode).toBe("full-reuse");
    expect(warm.verificationMode).toBe("full-reuse");
    expect(recovered.launchProof).toBe(first.launchProof);
    await expect(verifyManagedRuntimeLaunch({ currentCliPath: first.cliPath, launchProof: first.launchProof, homeDir })).resolves.toMatchObject({ installRoot: first.installRoot });
  });

  it("fails closed and removes staging when installed CLI bytes do not match", async () => {
    const source = await fixturePackage();
    const homeDir = await homeFixture();
    const deps = fakeInstallerDeps(async (input) => {
      await materializeInstalledPackage(input, Buffer.from("different CLI"));
    });

    await expect(ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    }, deps)).rejects.toThrow("does not match the executing CLI SHA-256");

    const abiRoot = join(homeDir, ".mono-agent", "runtimes", "agent-app", "9.8.7");
    const descendants = await recursiveNames(abiRoot);
    expect(descendants.some((name) => name.includes(".staging-"))).toBe(false);
    expect(descendants.some((name) => name === ".mono-agent-runtime.json")).toBe(false);
  });

  it("quarantines an invalid prior root and atomically replaces it without deleting old evidence", async () => {
    const source = await fixturePackage();
    const homeDir = await homeFixture();
    let installs = 0;
    const deps = fakeInstallerDeps(async (input) => {
      installs += 1;
      await materializeInstalledPackage(input, await readFile(source.cliPath));
    });
    const first = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    }, deps);
    await writeFile(first.cliPath, "tampered", "utf8");

    const repaired = await ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    }, deps);

    expect(installs).toBe(2);
    expect(await readFile(repaired.cliPath, "utf8")).toBe(source.bytes);
    const quarantineRoot = join(dirname(first.installRoot), "quarantine");
    const quarantined = await readdir(quarantineRoot);
    expect(quarantined).toHaveLength(1);
    expect(await readFile(join(
      quarantineRoot,
      quarantined[0]!,
      "node_modules",
      "@mono-agent",
      "app",
      "dist",
      "cli.js",
    ), "utf8")).toBe("tampered");
  });

  it("does not steal a live installer and reports the overall 30-minute wait cap", async () => {
    const source = await fixturePackage();
    const homeDir = await homeFixture();
    let unblock!: () => void;
    let started!: () => void;
    const installStarted = new Promise<void>((resolvePromise) => { started = resolvePromise; });
    const holdInstall = new Promise<void>((resolvePromise) => { unblock = resolvePromise; });
    const firstDeps = fakeInstallerDeps(async (input) => {
      started();
      await holdInstall;
      await materializeInstalledPackage(input, await readFile(source.cliPath));
    });
    const first = ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    }, firstDeps);
    await installStarted;
    let secondInstalls = 0;
    const secondDeps = fakeInstallerDeps(async () => { secondInstalls += 1; });
    const progress: ManagedRuntimeProgress[] = [];

    await expect(ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
      onProgress: (event) => progress.push(event),
    }, secondDeps )).rejects.toThrow("after 30 minutes. The live owner was not interrupted");
    expect(secondInstalls).toBe(0);
    const waiting = progress.filter((event) => event.phase === "waiting");
    expect(waiting.length).toBeLessThanOrEqual(61);
    for (let index = 1; index < waiting.length; index += 1)
      expect(waiting[index]!.elapsedMs - waiting[index - 1]!.elapsedMs).toBeGreaterThanOrEqual(30_000);

    unblock();
    await expect(first).resolves.toMatchObject({ packageVersion: "9.8.7" });
  });

  it("coalesces behind a live installation taking longer than five minutes with visible waiter progress", async () => {
    const source = await fixturePackage();
    const homeDir = await homeFixture();
    let unblock!: () => void;
    let started!: () => void;
    let publishedUnderLock!: () => void;
    let installFinished = false;
    let parked = false;
    const installStarted = new Promise<void>((resolvePromise) => { started = resolvePromise; });
    const holdInstall = new Promise<void>((resolvePromise) => { unblock = resolvePromise; });
    // The installer's launch-boundary wait is the exact window in which the
    // runtime is already fast-verifiable and the install lock is still held.
    // Both sides synchronize on it instead of racing simulated waiter time
    // against the installer's real publication and release work.
    const publishedWhileLocked = new Promise<void>((resolvePromise) => { publishedUnderLock = resolvePromise; });
    let waiterSettled: Promise<unknown> = Promise.resolve();
    const firstBase = fakeInstallerDeps(async (input) => {
      started();
      await holdInstall;
      await materializeInstalledPackage(input, await readFile(source.cliPath));
      installFinished = true;
    });
    const first = ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
    }, {
      ...firstBase,
      sleep: async (ms) => {
        await firstBase.sleep(ms);
        if (!installFinished || parked) return;
        parked = true;
        publishedUnderLock();
        await waiterSettled;
      },
    });
    await installStarted;

    const progress: ManagedRuntimeProgress[] = [];
    let elapsed = 0;
    let now = 1_000_000;
    let secondInstalls = 0;
    let releaseRequested = false;
    const secondBase = fakeInstallerDeps(async () => { secondInstalls += 1; });
    const second = ensureManagedBackgroundRuntime({
      currentCliPath: source.cliPath,
      nodePath: process.execPath,
      homeDir,
      onProgress: (event) => progress.push(event),
    }, {
      ...secondBase,
      now: () => now,
      sleep: async (ms) => {
        elapsed += ms;
        now += ms;
        if (elapsed < 390_000) {
          await Promise.resolve();
          return;
        }
        if (!releaseRequested) {
          releaseRequested = true;
          unblock();
        }
        await publishedWhileLocked;
      },
    });
    waiterSettled = second.then(() => undefined, () => undefined);

    await expect(first).resolves.toMatchObject({ verificationMode: "installed" });
    await expect(second).resolves.toMatchObject({ verificationMode: "fast-reuse" });
    expect(elapsed).toBeGreaterThanOrEqual(390_000);
    expect(progress.some((event) => event.phase === "waiting" && event.ownerPid === process.pid
      && event.elapsedMs > 300_000)).toBe(true);
    expect(progress.at(-1)?.phase).toBe("ready");
    expect(secondInstalls).toBe(0);
  });

  it("keeps the stale-quarantine race loser waiting for the winner after five minutes", async () => {
    const source = await fixturePackage();
    const homeDir = await homeFixture();
    const input = { currentCliPath: source.cliPath, nodePath: process.execPath, homeDir };
    const seed = await ensureManagedBackgroundRuntime(input);
    await writeFile(join(seed.installRoot, ".mono-agent-runtime.json"), "{}\n");
    const lockDir = join(dirname(seed.installRoot), `.${basename(seed.installRoot)}.lock`);
    const ownerA = incarnation("boot-current", "owner-a");
    const ownerB = incarnation("boot-current", "owner-b");
    await mkdir(lockDir, { mode: 0o700 });
    await writeFile(join(lockDir, "owner.json"), JSON.stringify({ pid: 424242, incarnation: ownerA }), { mode: 0o600 });
    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => { resolve = done; });
      return { promise, resolve };
    };
    const loserObservedDead = deferred(), winnerStarted = deferred(), releaseWinner = deferred(), published = deferred();
    let alive = true, elapsed = 0, now = 1_000_000, releaseRequested = false, installed = false;
    let winnerInstalls = 0, loserInstalls = 0;
    const progress: ManagedRuntimeProgress[] = [];
    let loserSettled: Promise<unknown> = Promise.resolve();
    const loser = ensureManagedBackgroundRuntime({ ...input, onProgress: (event) => progress.push(event) }, {
      ...fakeInstallerDeps(async () => { loserInstalls += 1; }),
      now: () => now,
      randomId: () => "loser",
      isSameProcessIncarnation: async (_pid, expected) => {
        if (expected.processStartId === ownerA.processStartId) {
          if (alive) return true;
          // The primitive has pinned A. B acquires before C compares that observation.
          loserObservedDead.resolve();
          await winnerStarted.promise;
          return false;
        }
        return expected.processStartId === ownerB.processStartId;
      },
      sleep: async (ms) => {
        elapsed += ms; now += ms;
        if (elapsed >= 390_000) alive = false;
        if (!alive && winnerInstalls > 0) {
          if (!releaseRequested) { releaseRequested = true; releaseWinner.resolve(); }
          await published.promise;
        }
      },
    });
    loserSettled = loser.then(() => undefined, () => undefined);
    await loserObservedDead.promise;
    const winner = ensureManagedBackgroundRuntime(input, {
      ...fakeInstallerDeps(async (installInput) => {
        winnerInstalls += 1; winnerStarted.resolve();
        await releaseWinner.promise;
        await materializeInstalledPackage(installInput, await readFile(source.cliPath));
        installed = true;
      }),
      now: () => now,
      randomId: () => "winner",
      currentProcessIncarnation: async () => ownerB,
      isSameProcessIncarnation: (_pid, expected) => expected.processStartId !== ownerA.processStartId,
      sleep: async () => { if (installed) { published.resolve(); await loserSettled; } },
    });
    const [winningRuntime, reusedRuntime] = await Promise.all([winner, loser]);
    expect(winningRuntime.verificationMode).toBe("repaired");
    expect(reusedRuntime.verificationMode).toBe("fast-reuse");
    expect(reusedRuntime.installRoot).toBe(winningRuntime.installRoot);
    expect(winnerInstalls).toBe(1);
    expect(loserInstalls).toBe(0);
    expect(elapsed).toBeGreaterThanOrEqual(390_000);
    const waiting = progress.filter((event) => event.phase === "waiting");
    expect(waiting.some((event) => event.ownerPid === 424242)).toBe(true);
    expect(waiting.some((event) => event.ownerPid === process.pid)).toBe(true);
    for (let index = 1; index < waiting.length; index += 1) {
      if (waiting[index]!.ownerPid === waiting[index - 1]!.ownerPid)
        expect(waiting[index]!.elapsedMs - waiting[index - 1]!.elapsedMs).toBeGreaterThanOrEqual(30_000);
    }
    expect(waiting.length).toBeLessThanOrEqual(16);
  }, 15_000);

  it("repairs an install lock whose PID was reused by a different process incarnation", async () => {
    await expectRepairFromStaleRuntimeLock(incarnation("boot-current", "start-old"));
  });

  it("repairs an install lock left by a prior boot even when its PID is live again", async () => {
    await expectRepairFromStaleRuntimeLock(incarnation("boot-prior", "start-current"));
  });
});

describe("sanitizeManagedBackgroundWorkerEnvironment", () => {
  it("keeps only operational values and consumes the internal marker", () => {
    const env: Record<string, string | undefined> = {
      [MANAGED_BACKGROUND_WORKER_ENV]: "1",
      PATH: "/usr/bin",
      HOME: "/home/u",
      OPENAI_API_KEY: "secret",
      MONO_AGENT_MODEL: "hostile-override",
    };
    sanitizeManagedBackgroundWorkerEnvironment(env);
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/u" });
  });

  it("does nothing without the internal marker", () => {
    const env = { PATH: "/usr/bin", OPENAI_API_KEY: "shell-value" };
    sanitizeManagedBackgroundWorkerEnvironment(env);
    expect(env.OPENAI_API_KEY).toBe("shell-value");
  });
});

function fakeInstallerDeps(
  installPackage: ManagedBackgroundRuntimeDeps["installPackage"],
): ManagedBackgroundRuntimeDeps {
  let now = 1_000_000;
  let id = 0;
  return {
    now: () => now,
    sleep: async (ms) => { now += ms; },
    randomId: () => `test-${id += 1}`,
    installPackage,
    currentProcessIncarnation: async () => TEST_PROCESS_INCARNATION,
    isSameProcessIncarnation: (_pid, expected) =>
      expected.bootSessionId === TEST_PROCESS_INCARNATION.bootSessionId
      && expected.processStartId === TEST_PROCESS_INCARNATION.processStartId,
  };
}

async function expectRepairFromStaleRuntimeLock(staleIncarnation: ProcessIncarnation): Promise<void> {
  const source = await fixturePackage();
  const homeDir = await homeFixture();
  const firstDeps = fakeInstallerDeps(async (input) => {
    await materializeInstalledPackage(input, await readFile(source.cliPath));
  });
  const first = await ensureManagedBackgroundRuntime({
    currentCliPath: source.cliPath,
    nodePath: process.execPath,
    homeDir,
  }, firstDeps);
  await writeFile(join(first.installRoot, ".mono-agent-runtime.json"), "{}\n", "utf8");

  const lockDir = join(dirname(first.installRoot), `.${basename(first.installRoot)}.lock`);
  await mkdir(lockDir, { mode: 0o700 });
  await writeFile(join(lockDir, "owner.json"), `${JSON.stringify({
    pid: process.pid,
    createdAt: new Date(0).toISOString(),
    incarnation: staleIncarnation,
  })}\n`, { encoding: "utf8", mode: 0o600 });

  const repaired = await ensureManagedBackgroundRuntime({
    currentCliPath: source.cliPath,
    nodePath: process.execPath,
    homeDir,
  }, fakeInstallerDeps(async (input) => {
    await materializeInstalledPackage(input, await readFile(source.cliPath));
  }));

  expect(await readFile(repaired.cliPath, "utf8")).toBe(source.bytes);
  await expect(lstat(lockDir)).rejects.toMatchObject({ code: "ENOENT" });
}

async function materializeInstalledPackage(input: ManagedRuntimeInstallInput, cli: Buffer): Promise<void> {
  const packageRoot = join(input.stagingDir, "node_modules", "@mono-agent", "app");
  await mkdir(join(packageRoot, "dist"), { recursive: true });
  // The closure identity includes directory modes. The source fixture's root comes from mkdtemp,
  // which is always 0700, while these staged directories follow the ambient umask — so under the
  // default 022 the roots differ (0700 vs 0755) and the identity check fails for a reason that has
  // nothing to do with what was installed. A real install has a conventionally-moded root on both
  // sides; mirror the source root so the comparison is about content, not the caller's umask.
  await chmod(packageRoot, Number((await lstat(input.packageSource, { bigint: true })).mode & 0o777n));
  await writeFile(join(packageRoot, "dist", "cli.js"), cli);
  await writeFile(
    join(packageRoot, "dist", "launchd-maintenance-entry.js"),
    await readFile(join(input.packageSource, "dist", "launchd-maintenance-entry.js")),
  );
  await writeFile(
    join(packageRoot, "package.json"),
    await readFile(join(input.packageSource, "package.json")),
  );
  await writeFile(join(input.stagingDir, "package-lock.json"), `${JSON.stringify({
    lockfileVersion: 3,
    packages: {
      "node_modules/@mono-agent/app": {
        name: "@mono-agent/app",
        version: input.packageVersion,
      },
    },
  })}\n`, "utf8");
}

async function recursiveNames(path: string): Promise<string[]> {
  try {
    const entries = await readdir(path, { withFileTypes: true });
    const nested = await Promise.all(entries.map(async (entry) => [
      entry.name,
      ...(entry.isDirectory() ? await recursiveNames(join(path, entry.name)) : []),
    ]));
    return nested.flat();
  } catch {
    return [];
  }
}


it("refuses a manifest byte change between fingerprint and warm-proof comparison", async () => {
  const source = await fixturePackage();
  const homeDir = await homeFixture();
  const runtime = await ensureManagedBackgroundRuntime({
    currentCliPath: source.cliPath, nodePath: process.execPath, homeDir,
  }, fakeInstallerDeps(async (input) => {
    await materializeInstalledPackage(input, await readFile(source.cliPath));
  }));
  const marker = JSON.parse(await readFile(join(runtime.installRoot, ".mono-agent-runtime.json"), "utf8"));
  const layout = runtimeLayout(await realpath(homeDir), marker, "guarantee", 0);
  await expect(verifyRuntimeFast(layout, marker, await realpath(source.root), [])).resolves.toBe(true);
  const originalManifest = await readFile(layout.closureManifestPath);
  // Same parsed entries/modes/targets, different bytes. Only the second read
  // sees the race, after the independent on-disk fingerprint has passed.
  io.readFileReplacement = {
    path: layout.closureManifestPath, bytes: Buffer.concat([originalManifest, Buffer.from("\n")]), reads: 0,
  };
  await expect(verifyRuntimeFast(layout, marker, await realpath(source.root), [])).resolves.toBe(false);
  expect(io.readFileReplacement.reads).toBe(1);
});

it("refuses a runtime marker with a foreign package discriminator", () => {
  const identity = {
    packageVersion: "1.2.3", cliSha256: "a".repeat(64), sourceClosureSha256: "b".repeat(64),
    nodeAbi: "fixture-abi", platform: "darwin" as const, arch: "arm64",
  };
  const marker = {
    ...identity, schema: "mono-agent.managed-runtime.v5", packageName: "@mono-agent/agent-app",
    closureManifestSha256: "c".repeat(64), executionProofSha256: "d".repeat(64),
    reuseProofSha256: "e".repeat(64), installedAt: "2025-01-01T00:00:00.000Z",
  };
  expect(runtimeMarkerFromJson(marker, identity)).toEqual(marker);
  expect(runtimeMarkerFromJson({ ...marker, packageName: "@fixture/foreign-app" }, identity)).toBeUndefined();
});

it("refuses a file replaced between opening and the final fingerprint stat", async () => {
  const root = await homeFixture();
  const path = join(root, "entry.js");
  const bytes = "export const fixture = true;\n";
  await writeFile(path, bytes);
  await expect(fingerprintClosureFile(path, "entry.js")).resolves.toMatchObject({ bytes: Buffer.from(bytes) });
  let replacements = 0;
  io.beforeRead = async (opened) => {
    if (opened !== path) return;
    const replacement = join(root, "replacement.js");
    await writeFile(replacement, bytes);
    await rename(replacement, path);
    replacements += 1;
  };
  await expect(fingerprintClosureFile(path, "entry.js"))
    .rejects.toThrow("Managed runtime file entry.js changed while it was fingerprinted.");
  expect(replacements).toBe(1);
  expect(await readFile(path, "utf8")).toBe(bytes);
});
