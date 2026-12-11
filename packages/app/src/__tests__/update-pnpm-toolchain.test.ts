import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { buildChildEnvironment, PNPM_LAUNCHER_ENV } from "../service/update/apply-build.js";
import { runBoundedProcess } from "../service/update/bounded-process.js";
import { updatePaths } from "../service/update/policy.js";
import type { UpdatePaths } from "../service/update/policy.js";
import {
  adjacentNpmCli, DEFAULT_HOST_PNPM_PROBE, ensurePrivatePnpm, fixturePnpmTarball, forecastPnpm, hostPnpmCandidates, isCompatiblePnpm, packageManagerShim, parsePnpmPackageManager, PnpmToolchainError, probeHostPnpm,
  pnpmPackageVersion, privatePnpmDirectory, readPnpmTarball, removePnpmLauncher, selectHostPnpm, selectPnpm, verifyPrivatePnpm, writePnpmLauncher,
} from "../service/update/pnpm-toolchain.js";
import type { HostPnpmProbe, PnpmProvisionContext, ToolchainCommandRunner } from "../service/update/pnpm-toolchain.js";
import { fakePnpmMembers, packTarball, sha512Hex } from "./fixtures/pnpm-tarball.js";
import type { TarMember } from "./fixtures/pnpm-tarball.js";

const PROVENANCE_SCRIPT = fileURLToPath(new URL("../../../../scripts/build-with-provenance.mjs", import.meta.url));

/**
 * A real pnpm for the lifecycle test, found the way the updater finds one:
 * `npm_execpath` (the pnpm running this suite) and the fixed host locations,
 * each through the shim-aware probe, so a Corepack or version-manager shim
 * is recognized and never run. The version is asked from a neutral scratch
 * cwd with a private scratch HOME and offline settings. Undefined (the test
 * then skips with a reason) when no real pnpm is available.
 */
async function realPnpm(scratch: string): Promise<{ readonly argv: readonly string[]; readonly entry: string; readonly version: string } | undefined> {
  const node = realpathSync(process.execPath);
  const home = join(scratch, "probe-home");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const probe: HostPnpmProbe = {
    ...DEFAULT_HOST_PNPM_PROBE,
    version: async (argv) => {
      const result = await runBoundedProcess(argv[0]!, [...argv.slice(1), "--version"], {
        cwd: home,
        env: { PATH: `${dirname(node)}:/usr/bin:/bin`, HOME: home, LANG: "C", npm_config_offline: "true", COREPACK_ENABLE_NETWORK: "0", COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" },
        timeoutMs: 15_000,
        maxOutputBytes: 1_024,
      });
      const version = result.stdout.trim();
      return result.code === 0 && /^\d+\.\d+\.\d+$/u.test(version) ? version : undefined;
    },
  };
  const execPath = process.env.npm_execpath;
  const candidates = [...(execPath !== undefined && /pnpm/u.test(execPath) ? [execPath] : []), ...hostPnpmCandidates(node)];
  for (const candidate of candidates) {
    const probed = await probeHostPnpm(candidate, node, probe);
    if (typeof probed === "object") return { argv: probed.argv, entry: probed.argv.at(-1)!, version: probed.version };
  }
  return undefined;
}

interface LifecycleRecord { readonly label: string; readonly lookup: string; readonly runner: string | null }

/**
 * A miniature of the repository's build: the root `build` script runs the
 * real provenance script's child runner over its BUILD_COMMANDS (with this
 * Node directory standing in for the one beside the executing Node), and the
 * web package's build calls `pnpm --dir webapp run build` like the real one.
 * Every script records its bare `pnpm --version` lookup and the pnpm running it.
 */
function lifecycleWorkspace(parent: string, nodeBin: string): { readonly root: string; records(): LifecycleRecord[]; reset(): void } {
  const root = join(parent, "workspace");
  const results = join(root, "records.jsonl");
  const write = (path: string, value: unknown) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof value === "string" ? value : `${JSON.stringify(value)}\n`);
  };
  write("package.json", { name: "lifecycle-fixture", private: true, scripts: { build: "node record.mjs top && node driver.mjs" } });
  write("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
  write("record.mjs", [
    `import { appendFileSync } from "node:fs";`,
    `import { spawnSync } from "node:child_process";`,
    `const lookup = spawnSync("/bin/sh", ["-c", "pnpm --version"], { encoding: "utf8" }).stdout.trim();`,
    `appendFileSync(${JSON.stringify(results)}, JSON.stringify({ label: process.argv[2], lookup, runner: process.env.npm_execpath ?? null }) + "\\n");`,
    "",
  ].join("\n"));
  write("driver.mjs", [
    `import { BUILD_COMMANDS, runBuildCommand } from ${JSON.stringify(pathToFileURL(PROVENANCE_SCRIPT).href)};`,
    `for (const [command, args] of BUILD_COMMANDS) {`,
    `  const result = runBuildCommand(command, args, { cwd: process.cwd(), stdio: "inherit", nodeBin: ${JSON.stringify(nodeBin)} });`,
    `  if (result.status !== 0) process.exit(result.status);`,
    `}`,
    "",
  ].join("\n"));
  write("packages/app/package.json", { name: "app", private: true, scripts: { build: "node ../../record.mjs app" } });
  write("packages/web/package.json", { name: "web", private: true, dependencies: { app: "workspace:*" }, scripts: { build: "node ../../record.mjs web && pnpm --dir webapp run build" } });
  write("packages/web/webapp/package.json", { name: "webapp", private: true, scripts: { build: "node ../../../record.mjs webapp" } });
  return {
    root,
    records: () => (existsSync(results) ? readFileSync(results, "utf8").trim().split("\n").map((line) => JSON.parse(line) as LifecycleRecord) : []),
    reset: () => rmSync(results, { force: true }),
  };
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Host {
  readonly root: string;
  readonly home: string;
  readonly paths: UpdatePaths;
  /** The recorded real Node: a link to this test's Node inside a fictional runtime that has npm next to it. */
  readonly node: string;
}

function host(options: { readonly npm?: boolean } = {}): Host {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mono-pnpm-")));
  roots.push(root);
  const home = join(root, "home", "morgan");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const bin = join(root, "runtime", "bin");
  mkdirSync(bin, { recursive: true });
  const node = join(bin, "node");
  symlinkSync(process.execPath, node);
  if (options.npm !== false) {
    mkdirSync(join(root, "runtime", "lib", "node_modules", "npm", "bin"), { recursive: true });
    writeFileSync(adjacentNpmCli(node), "// fictional npm\n");
  }
  return { root, home, paths: updatePaths(home), node };
}

/** Hosts with pnpm at fixed locations (fictional); the probe records every path it was asked about. */
function probe(versions: Readonly<Record<string, string>>, asked: string[] = []): HostPnpmProbe {
  return {
    resolve: async (path) => { asked.push(path); return versions[path] === undefined ? undefined : path; },
    trusted: async () => true,
    isScript: async () => false,
    version: async (argv) => versions[argv.at(-1)!],
  };
}

const NONE = probe({});

interface NpmCall { readonly argv: readonly string[]; readonly cwd: string; readonly env: Readonly<Record<string, string>> }

/** Fake `npm pack`: drops the given tarball into --pack-destination, and prints a canary that must never be kept. */
function fakeNpm(tarball: Buffer | undefined, calls: NpmCall[], code = 0): ToolchainCommandRunner {
  return async (argv, options) => {
    calls.push({ argv: [...argv], cwd: options.cwd, env: options.env });
    const destination = argv[argv.indexOf("--pack-destination") + 1]!;
    if (tarball !== undefined) writeFileSync(join(destination, "pnpm-11.20.0.tgz"), tarball);
    return { code, stdout: "npm notice //registry.example.invalid/:_authToken=canary-npm-token", stderr: "npm error canary", timedOut: false, truncated: false };
  };
}

function provision(h: Host, run: ToolchainCommandRunner, extra: Partial<PnpmProvisionContext> = {}): PnpmProvisionContext {
  return { node: h.node, paths: h.paths, homeDir: h.home, run, fixtureHome: null, probe: NONE, ...extra };
}

function toolsEntries(h: Host): string[] {
  const tools = join(h.paths.directory, "tools");
  return existsSync(tools) ? readdirSync(tools).sort() : [];
}

const GOOD = packTarball(fakePnpmMembers("11.20.0"));
const PIN = { version: "11.20.0", sha512: sha512Hex(GOOD) };

describe("pnpm pin and compatibility", () => {
  it("reads the version and the sha512 from packageManager", () => {
    const hash = "ab".repeat(64);
    expect(parsePnpmPackageManager(`pnpm@11.18.0+sha512.${hash}`)).toEqual({ version: "11.18.0", sha512: hash });
    expect(parsePnpmPackageManager(`pnpm@11.18.0+sha512.${hash.toUpperCase()}`)).toEqual({ version: "11.18.0", sha512: hash });
    expect(parsePnpmPackageManager("pnpm@11.18.0")).toEqual({ version: "11.18.0" });
    // Another algorithm or a malformed hash is no hash (provisioning then refuses).
    expect(parsePnpmPackageManager(`pnpm@11.18.0+sha224.${"ab".repeat(28)}`)).toEqual({ version: "11.18.0" });
    expect(parsePnpmPackageManager("npm@10.0.0")).toBeUndefined();
    // Only exact release pins: a prerelease, range or tag is refused by the preflight with fixed guidance.
    expect(parsePnpmPackageManager("pnpm@11.0.0-rc.1")).toBeUndefined();
    expect(parsePnpmPackageManager(`pnpm@11.0.0-rc.1+sha512.${hash}`)).toBeUndefined();
    expect(parsePnpmPackageManager("pnpm@^11.18.0")).toBeUndefined();
    expect(parsePnpmPackageManager("pnpm@latest")).toBeUndefined();
    expect(parsePnpmPackageManager("pnpm@11")).toBeUndefined();
  });

  it("accepts the same major at or above the pin and rejects anything else", () => {
    expect(isCompatiblePnpm("11.18.0", "11.18.0")).toBe(true);
    expect(isCompatiblePnpm("11.18.3", "11.18.0")).toBe(true);
    expect(isCompatiblePnpm("11.20.0", "11.18.0")).toBe(true);
    expect(isCompatiblePnpm("11.17.9", "11.18.0")).toBe(false);
    expect(isCompatiblePnpm("11.18.0", "11.18.1")).toBe(false);
    expect(isCompatiblePnpm("12.28.0", "11.18.0")).toBe(false);
    expect(isCompatiblePnpm("10.30.0", "11.18.0")).toBe(false);
  });
});

describe("host pnpm selection", () => {
  it("probes exactly the three fixed locations, never PATH", async () => {
    const h = host();
    expect(hostPnpmCandidates(h.node)).toEqual([join(h.root, "runtime", "bin", "pnpm"), "/opt/homebrew/bin/pnpm", "/usr/local/bin/pnpm"]);
    const elsewhere = join(h.root, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "pnpm"), "#!/bin/sh\necho 11.20.0\n", { mode: 0o755 });
    const asked: string[] = [];
    const saved = process.env.PATH;
    process.env.PATH = `${elsewhere}:${saved ?? ""}`;
    try {
      const selected = await selectPnpm({ version: "11.18.0" }, { node: h.node, paths: h.paths, probe: probe({}, asked), fixtureHome: null });
      expect(selected).toMatchObject({ code: "tool-unavailable" });
    } finally {
      process.env.PATH = saved;
    }
    expect(asked).toEqual(hostPnpmCandidates(h.node));
  });

  it("keeps searching past an incompatible pnpm and takes the first compatible one", async () => {
    const node = "/opt/example/bin/node";
    const versions = { "/opt/example/bin/pnpm": "11.17.0", "/opt/homebrew/bin/pnpm": "12.28.0", "/usr/local/bin/pnpm": "11.19.2" };
    expect(await selectHostPnpm(hostPnpmCandidates(node), "11.18.0", node, probe(versions))).toEqual({ argv: ["/usr/local/bin/pnpm"], version: "11.19.2" });
    expect(await selectHostPnpm(hostPnpmCandidates(node), "11.20.0", node, probe(versions))).toEqual({ found: ["11.17.0", "12.28.0", "11.19.2"] });
    // A Node script runs through the recorded Node.
    const script = { ...probe({ "/opt/homebrew/bin/pnpm": "11.18.0" }), isScript: async () => true };
    expect(await selectHostPnpm(hostPnpmCandidates(node), "11.18.0", node, script)).toEqual({ argv: [node, "/opt/homebrew/bin/pnpm"], version: "11.18.0" });
  });

  it("recognizes package-manager shims at the fixed locations and never runs them", async () => {
    const h = host();
    const ran = join(h.root, "ran");
    // Corepack's pnpm entry (what `corepack enable` links), a shell wrapper that execs Corepack, and asdf/mise-style shims.
    const corepack = join(h.root, "lib", "node_modules", "corepack", "dist", "pnpm.js");
    mkdirSync(join(corepack, ".."), { recursive: true });
    writeFileSync(corepack, `#!/usr/bin/env node\nrequire("node:fs").appendFileSync(${JSON.stringify(ran)}, "corepack\\n"); console.log("11.20.0");\n`, { mode: 0o755 });
    mkdirSync(join(h.root, "bin"));
    symlinkSync(corepack, join(h.root, "bin", "pnpm"));
    const wrapper = join(h.root, "wrapper-pnpm");
    writeFileSync(wrapper, `#!/bin/sh\necho wrapper >> ${JSON.stringify(ran)}\nexec corepack pnpm "$@"\n`, { mode: 0o755 });
    const asdf = join(h.root, "asdf-pnpm");
    writeFileSync(asdf, `#!/usr/bin/env bash\necho asdf >> ${JSON.stringify(ran)}\nexec asdf exec "pnpm" "$@"\n`, { mode: 0o755 });
    const shims = join(h.root, "share", "mise", "shims");
    mkdirSync(shims, { recursive: true });
    writeFileSync(join(shims, "pnpm"), `#!/bin/sh\necho mise >> ${JSON.stringify(ran)}\necho 11.20.0\n`, { mode: 0o755 });
    // A real pnpm-like script at the end proves the default probe does run non-shims.
    const genuine = join(h.root, "genuine-pnpm");
    writeFileSync(genuine, "#!/bin/sh\necho 11.20.0\n", { mode: 0o755 });
    const candidates = [join(h.root, "bin", "pnpm"), wrapper, asdf, join(shims, "pnpm")];
    expect(await selectHostPnpm(candidates, "11.18.0", realpathSync(process.execPath))).toEqual({ found: [], shims: true });
    expect(await selectHostPnpm([...candidates, genuine], "11.18.0", realpathSync(process.execPath))).toEqual({ argv: [genuine], version: "11.20.0" });
    // The same per-candidate probe the fixture harness uses to list host versions.
    for (const candidate of candidates) expect(await probeHostPnpm(candidate, realpathSync(process.execPath))).toBe("shim");
    expect(await probeHostPnpm(genuine, realpathSync(process.execPath))).toEqual({ argv: [genuine], version: "11.20.0" });
    expect(existsSync(ran)).toBe(false);
    // pnpm's own CommonJS entry mentions Corepack in a comment; it is judged by its path, not its text.
    const own = join(h.root, "lib", "node_modules", "pnpm", "bin", "pnpm.cjs");
    mkdirSync(join(own, ".."), { recursive: true });
    writeFileSync(own, "#!/usr/bin/env node\n// CommonJS shim for compatibility with older Corepack versions\nimport('./pnpm.mjs')\n");
    expect(await packageManagerShim(own)).toBe(false);
    const selected = await selectPnpm({ version: "11.18.0" }, { node: h.node, paths: h.paths, probe: { ...probe({}), shim: async () => true, resolve: async (path) => path, trusted: async () => true }, fixtureHome: null });
    expect(selected).toMatchObject({ code: "tool-unavailable", message: expect.stringContaining("package-manager shims there (such as Corepack) are not used") });
  });

  it("uses a compatible host pnpm without looking at the private copy", async () => {
    const h = host();
    const selected = await selectPnpm(PIN, { node: h.node, paths: h.paths, probe: probe({ "/opt/homebrew/bin/pnpm": "11.21.0" }), fixtureHome: null });
    expect(selected).toEqual({ kind: "host", argv: ["/opt/homebrew/bin/pnpm"], version: "11.21.0" });
  });
});

describe("read-only selection when no host pnpm is compatible", () => {
  it("reports \"install\" without writing or downloading anything", async () => {
    const h = host();
    const selected = await selectPnpm(PIN, { node: h.node, paths: h.paths, probe: probe({ "/opt/homebrew/bin/pnpm": "12.28.0" }), fixtureHome: null });
    expect(selected).toEqual({ kind: "install", version: "11.20.0", sha512: PIN.sha512 });
    expect(existsSync(join(h.home, ".mono-agent"))).toBe(false);
  });

  it("refuses with fixed guidance when the pin has no hash", async () => {
    const h = host();
    const mismatch = await selectPnpm({ version: "11.20.0" }, { node: h.node, paths: h.paths, probe: probe({ "/usr/local/bin/pnpm": "11.18.0" }), fixtureHome: null });
    expect(mismatch).toMatchObject({ code: "pnpm-version-mismatch", message: expect.stringMatching(/found pnpm 11\.18\.0.*carries no sha512 hash.*Install a compatible pnpm/u) });
    const none = await selectPnpm({ version: "11.20.0" }, { node: h.node, paths: h.paths, probe: NONE, fixtureHome: null });
    expect(none).toMatchObject({ code: "tool-unavailable", message: expect.stringContaining("no sha512 hash") });
  });

  it("refuses when no npm sits next to the recorded Node", async () => {
    const h = host({ npm: false });
    const selected = await selectPnpm(PIN, { node: h.node, paths: h.paths, probe: NONE, fixtureHome: null });
    expect(selected).toMatchObject({ code: "tool-unavailable", message: expect.stringContaining("no npm was found next to this Node") });
  });

  it("under the fixture scope offers only a fixture-local tarball", async () => {
    const h = host();
    const denied = await selectPnpm(PIN, { node: h.node, paths: h.paths, probe: NONE, fixtureHome: h.home });
    expect(denied).toMatchObject({ code: "tool-unavailable", message: expect.stringContaining("only from a fixture-local tarball") });
    mkdirSync(join(h.paths.directory, "tools", "fixture"), { recursive: true, mode: 0o700 });
    writeFileSync(fixturePnpmTarball(h.paths, PIN.version), GOOD, { mode: 0o600 });
    expect(await selectPnpm(PIN, { node: h.node, paths: h.paths, probe: NONE, fixtureHome: h.home })).toMatchObject({ kind: "install" });
  });
});

describe("status's pnpm forecast (static evidence only, nothing runs)", () => {
  /** The real filesystem probe, limited to this host's own candidate (never the machine's /opt/homebrew or /usr/local). */
  const local = (h: Host): HostPnpmProbe => ({
    ...DEFAULT_HOST_PNPM_PROBE,
    resolve: async (path) => (path.startsWith(h.root) ? await DEFAULT_HOST_PNPM_PROBE.resolve(path) : undefined),
    version: async () => { throw new Error("status must never run a pnpm"); },
  });

  /** An npm-style global pnpm next to Node: bin/pnpm links into the package, whose entry records any run. */
  function packagedPnpm(h: Host, version: string, ran: string): void {
    const pkg = join(h.root, "runtime", "lib", "node_modules", "pnpm");
    mkdirSync(join(pkg, "bin"), { recursive: true });
    writeFileSync(join(pkg, "package.json"), `${JSON.stringify({ name: "pnpm", version })}\n`, { mode: 0o644 });
    writeFileSync(join(pkg, "bin", "pnpm.cjs"), `#!/usr/bin/env node\nrequire("node:fs").appendFileSync(${JSON.stringify(ran)}, "ran\\n");\n`, { mode: 0o755 });
    symlinkSync(join(pkg, "bin", "pnpm.cjs"), join(h.root, "runtime", "bin", "pnpm"));
  }

  it("reads a packaged host pnpm's version from its package.json without running it", async () => {
    const h = host();
    const ran = join(h.root, "ran");
    packagedPnpm(h, "11.21.0", ran);
    expect(await forecastPnpm(PIN, { node: h.node, paths: h.paths, probe: local(h), fixtureHome: null })).toEqual({ kind: "host", version: "11.21.0" });
    // An incompatible packaged pnpm is not selected: the updater would install the pin.
    expect(await forecastPnpm({ ...PIN, version: "12.0.0" }, { node: h.node, paths: h.paths, probe: local(h), fixtureHome: null })).toEqual({ kind: "install", version: "12.0.0" });
    expect(existsSync(ran)).toBe(false);
  });

  it("leaves a custom wrapper or compiled binary to the update instead of running it (not a blocker)", async () => {
    const h = host();
    const ran = join(h.root, "ran");
    writeFileSync(join(h.root, "runtime", "bin", "pnpm"), `#!/bin/sh\necho wrapper >> ${JSON.stringify(ran)}\nmkdir -p "$HOME/.cache/wrapper"\necho 11.20.0\n`, { mode: 0o755 });
    expect(await forecastPnpm(PIN, { node: h.node, paths: h.paths, probe: local(h), fixtureHome: null })).toEqual({ kind: "host-unverified" });
    expect(existsSync(ran)).toBe(false);
    // A package.json that is not pnpm's own says nothing about the version.
    writeFileSync(join(h.root, "runtime", "package.json"), `${JSON.stringify({ name: "pnpm-wrapper", version: "11.20.0" })}\n`);
    expect(await pnpmPackageVersion(join(h.root, "runtime", "bin", "pnpm"))).toBeUndefined();
  });

  it("uses the verified private copy, or forecasts an install, with no host pnpm", async () => {
    const h = host();
    expect(await forecastPnpm(PIN, { node: h.node, paths: h.paths, probe: local(h), fixtureHome: null })).toEqual({ kind: "install", version: PIN.version });
    await ensurePrivatePnpm(PIN, provision(h, fakeNpm(GOOD, [])));
    expect(await forecastPnpm(PIN, { node: h.node, paths: h.paths, probe: local(h), fixtureHome: null })).toEqual({ kind: "private", version: PIN.version });
    // No hash and no host pnpm: the same fixed refusal as admission.
    expect(await forecastPnpm({ version: "11.20.0" }, { node: h.node, paths: h.paths, probe: local(h), fixtureHome: null })).toMatchObject({ code: "tool-unavailable" });
  });

  it("refuses a manifest it cannot trust (a link, or writable by others)", async () => {
    const h = host();
    const pkg = join(h.root, "pkg");
    mkdirSync(join(pkg, "bin"), { recursive: true });
    writeFileSync(join(pkg, "real.json"), `${JSON.stringify({ name: "pnpm", version: "11.20.0" })}\n`);
    symlinkSync(join(pkg, "real.json"), join(pkg, "package.json"));
    expect(await pnpmPackageVersion(join(pkg, "bin", "pnpm.cjs"))).toBeUndefined();
    rmSync(join(pkg, "package.json"));
    writeFileSync(join(pkg, "package.json"), `${JSON.stringify({ name: "pnpm", version: "11.20.0" })}\n`);
    chmodSync(join(pkg, "package.json"), 0o666);
    expect(await pnpmPackageVersion(join(pkg, "bin", "pnpm.cjs"))).toBeUndefined();
    chmodSync(join(pkg, "package.json"), 0o644);
    expect(await pnpmPackageVersion(join(pkg, "bin", "pnpm.cjs"))).toBe("11.20.0");
  });
});

describe("private pnpm provisioning (runner only)", () => {
  it("packs the exact pin with the owner's HOME and config, verifies it, publishes it, and keeps no npm output", async () => {
    const h = host();
    const calls: NpmCall[] = [];
    const notes: string[] = [];
    const argv = await ensurePrivatePnpm(PIN, provision(h, fakeNpm(GOOD, calls), { note: (message) => { notes.push(message); } }));
    const directory = privatePnpmDirectory(h.paths, PIN);
    expect(argv).toEqual([h.node, join(directory, "package", "bin", "pnpm.mjs")]);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.argv.slice(0, 4)).toEqual([h.node, adjacentNpmCli(h.node), "pack", "pnpm@11.20.0"]);
    expect(call.argv).toContain("--ignore-scripts");
    expect(call.argv).toContain("--logs-max=0");
    // No registry override: the owner's ~/.npmrc (via HOME) decides registry and proxy.
    expect(call.argv.some((arg) => arg.startsWith("--registry"))).toBe(false);
    expect(call.env).toEqual({ HOME: h.home, PATH: `${join(h.root, "runtime", "bin")}:/usr/bin:/bin`, LANG: "C" });
    expect(call.cwd.startsWith(join(h.paths.directory, "tools", ".staging-"))).toBe(true);
    // Published atomically; the staging area is gone; npm's output was never kept.
    expect(toolsEntries(h)).toEqual([`pnpm-11.20.0-${PIN.sha512}`]);
    expect(readdirSync(directory).sort()).toEqual(["package", "pnpm.tgz"]);
    expect(JSON.stringify(notes)).not.toContain("canary");
    const version = await runBoundedProcess(argv[0]!, [...argv.slice(1), "--version"], { cwd: "/", env: { PATH: "/usr/bin:/bin" }, timeoutMs: 15_000, maxOutputBytes: 1_024 });
    expect(version.stdout.trim()).toBe("11.20.0");
  });

  it("reuses a revalidated copy offline and replaces a tampered one", async () => {
    const h = host();
    const calls: NpmCall[] = [];
    await ensurePrivatePnpm(PIN, provision(h, fakeNpm(GOOD, calls)));
    // Offline: a runner that cannot reach npm at all still gets the verified copy.
    const offline: ToolchainCommandRunner = async () => { throw new Error("no network in this test"); };
    const reused = await ensurePrivatePnpm(PIN, provision(h, offline));
    expect(reused[1]).toContain(`pnpm-11.20.0-${PIN.sha512}`);
    expect(await selectPnpm(PIN, { node: h.node, paths: h.paths, probe: NONE, fixtureHome: null })).toMatchObject({ kind: "private", argv: reused });
    // Tampered content is not reused: selection says "install" again and the runner replaces it.
    const directory = privatePnpmDirectory(h.paths, PIN);
    writeFileSync(join(directory, "package", "dist", "pnpm.mjs"), "export const injected = true;\n");
    expect(await selectPnpm(PIN, { node: h.node, paths: h.paths, probe: NONE, fixtureHome: null })).toMatchObject({ kind: "install" });
    await expect(ensurePrivatePnpm(PIN, provision(h, offline))).rejects.toBeInstanceOf(PnpmToolchainError);
    await ensurePrivatePnpm(PIN, provision(h, fakeNpm(GOOD, calls)));
    expect(readFileSync(join(directory, "package", "dist", "pnpm.mjs"), "utf8")).toBe("export {};\n");
    expect(calls).toHaveLength(2);
    // An extra file or a group-writable file is not reused either.
    writeFileSync(join(directory, "package", "extra.js"), "");
    expect(await selectPnpm(PIN, { node: h.node, paths: h.paths, probe: NONE, fixtureHome: null })).toMatchObject({ kind: "install" });
    rmSync(join(directory, "package", "extra.js"));
    chmodSync(join(directory, "package", "bin", "pnpm.mjs"), 0o775);
    expect(await selectPnpm(PIN, { node: h.node, paths: h.paths, probe: NONE, fixtureHome: null })).toMatchObject({ kind: "install" });
  });

  it("rejects a cached file of the wrong size, a hard-linked file and a link, reading no more than the tarball implies", async () => {
    const h = host();
    await ensurePrivatePnpm(PIN, provision(h, fakeNpm(GOOD, [])));
    const directory = privatePnpmDirectory(h.paths, PIN);
    const file = join(directory, "package", "dist", "pnpm.mjs");
    const original = readFileSync(file);
    // A much larger owner file in place of a small expected one: refused on its size, before any read.
    writeFileSync(file, Buffer.alloc(8 * 1024 * 1024, 0x61));
    expect(await verifyPrivatePnpm(directory, PIN, h.node)).toEqual({ reason: "a file has the wrong size" });
    writeFileSync(file, original);
    expect(await verifyPrivatePnpm(directory, PIN, h.node)).toMatchObject({ argv: [h.node, join(directory, "package", "bin", "pnpm.mjs")] });
    linkSync(file, join(h.root, "second-link"));
    expect(await verifyPrivatePnpm(directory, PIN, h.node)).toEqual({ reason: "a file is not an owner-private regular file" });
    rmSync(join(h.root, "second-link"));
    rmSync(file);
    symlinkSync(join(h.root, "elsewhere.mjs"), file);
    expect(await verifyPrivatePnpm(directory, PIN, h.node)).toEqual({ reason: "an unexpected entry is present" });
  });

  it("refuses a FIFO planted in the cache promptly instead of blocking on open", async () => {
    const h = host();
    await ensurePrivatePnpm(PIN, provision(h, fakeNpm(GOOD, [])));
    const directory = privatePnpmDirectory(h.paths, PIN);
    const tarball = join(directory, "pnpm.tgz");
    rmSync(tarball);
    // A FIFO with no writer: a blocking open(2) would never return.
    expect(spawnSync("mkfifo", ["-m", "600", tarball]).status).toBe(0);
    const started = Date.now();
    expect(await verifyPrivatePnpm(directory, PIN, h.node)).toEqual({ reason: "the kept tarball is not an owner-private regular file" });
    const file = join(directory, "package", "dist", "pnpm.mjs");
    rmSync(tarball);
    writeFileSync(tarball, GOOD, { mode: 0o600 });
    rmSync(file);
    expect(spawnSync("mkfifo", ["-m", "600", file]).status).toBe(0);
    expect(await verifyPrivatePnpm(directory, PIN, h.node)).toEqual({ reason: "an unexpected entry is present" });
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 15_000);

  it("verifies the tarball against the TARGET's pinned sha512 before extracting anything", async () => {
    const h = host();
    const other = packTarball(fakePnpmMembers("11.20.0", { extra: [{ path: "package/README.md", data: "substituted\n" }] }));
    const failure = await ensurePrivatePnpm(PIN, provision(h, fakeNpm(other, []))).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PnpmToolchainError);
    expect((failure as Error).message).toContain("does not match the sha512 the target pins");
    expect(toolsEntries(h)).toEqual([]);
  });

  it("refuses unsafe archive members and publishes nothing", async () => {
    const unsafe: readonly (readonly [string, TarMember])[] = [
      ["symbolic link", { path: "package/bin/link", type: "2", linkname: "/etc/hosts" }],
      ["hard link", { path: "package/bin/hard", type: "1", linkname: "package/package.json" }],
      ["absolute path", { path: "/tmp/escape.txt", data: "x" }],
      ["parent path", { path: "package/../escape.txt", data: "x" }],
      ["character device", { path: "package/dev", type: "3" }],
      ["FIFO", { path: "package/fifo", type: "6" }],
      ["outside package/", { path: "other/file.txt", data: "x" }],
      ["duplicate by case", { path: "package/PACKAGE.json", data: "{}" }],
    ];
    for (const [what, member] of unsafe) {
      const h = host();
      const tarball = packTarball([...fakePnpmMembers("11.20.0"), member]);
      expect(typeof readPnpmTarball(tarball), what).toBe("string");
      const failure = await ensurePrivatePnpm({ version: "11.20.0", sha512: sha512Hex(tarball) }, provision(h, fakeNpm(tarball, []))).catch((error: unknown) => error);
      expect((failure as Error).message, what).toContain("was refused");
      expect(toolsEntries(h), what).toEqual([]);
      expect(existsSync(join(h.root, "escape.txt")), what).toBe(false);
    }
  });

  it("refuses a package that is not exactly the pinned pnpm with a known entrypoint", async () => {
    for (const members of [
      fakePnpmMembers("11.20.1"),
      fakePnpmMembers("11.20.0", { name: "not-pnpm" }),
      fakePnpmMembers("11.20.0", { entry: "lib/run.js" }),
    ]) {
      const h = host();
      const tarball = packTarball(members);
      const failure = await ensurePrivatePnpm({ version: "11.20.0", sha512: sha512Hex(tarball) }, provision(h, fakeNpm(tarball, []))).catch((error: unknown) => error);
      expect((failure as Error).message).toContain("is not pnpm 11.20.0 with a known entrypoint");
      expect(toolsEntries(h)).toEqual([]);
    }
    // Long paths (pax) and the CommonJS entrypoint are accepted.
    const h = host();
    const long = `package/dist/${"nested/".repeat(16)}file.js`;
    const tarball = packTarball(fakePnpmMembers("11.20.0", { entry: "bin/pnpm.cjs", extra: [{ path: long, data: "module.exports = 1;\n" }] }));
    const argv = await ensurePrivatePnpm({ version: "11.20.0", sha512: sha512Hex(tarball) }, provision(h, fakeNpm(tarball, [])));
    expect(argv[1]!.endsWith(join("package", "bin", "pnpm.cjs"))).toBe(true);
  });

  it("fails with fixed text when npm fails, and needs npm and a hash", async () => {
    const h = host();
    const failed = await ensurePrivatePnpm(PIN, provision(h, fakeNpm(undefined, [], 1))).then(() => { throw new Error("expected a failure"); }, (error: unknown) => error as Error);
    expect(failed.message).toContain("npm pack exited 1");
    expect(failed.message).not.toContain("canary");
    expect(toolsEntries(h)).toEqual([]);
    const noNpm = host({ npm: false });
    const calls: NpmCall[] = [];
    expect((await ensurePrivatePnpm(PIN, provision(noNpm, fakeNpm(GOOD, calls))).then(() => { throw new Error("expected a failure"); }, (error: unknown) => error as Error)).message).toContain("No npm was found");
    expect((await ensurePrivatePnpm({ version: "11.20.0" }, provision(noNpm, fakeNpm(GOOD, calls))).then(() => { throw new Error("expected a failure"); }, (error: unknown) => error as Error)).message).toContain("no sha512 hash");
    expect(calls).toHaveLength(0);
  });

  it("under the fixture scope never runs npm: only the fixture-local tarball, through the same verifier", async () => {
    const h = host();
    const calls: NpmCall[] = [];
    const denied = await ensurePrivatePnpm(PIN, provision(h, fakeNpm(GOOD, calls), { fixtureHome: h.home })).then(() => { throw new Error("expected a failure"); }, (error: unknown) => error as Error);
    expect(denied.message).toContain("only from a fixture-local tarball");
    mkdirSync(join(h.paths.directory, "tools", "fixture"), { recursive: true, mode: 0o700 });
    const wrong = packTarball(fakePnpmMembers("11.20.0", { extra: [{ path: "package/x", data: "x" }] }));
    writeFileSync(fixturePnpmTarball(h.paths, PIN.version), wrong, { mode: 0o600 });
    expect((await ensurePrivatePnpm(PIN, provision(h, fakeNpm(GOOD, calls), { fixtureHome: h.home })).then(() => { throw new Error("expected a failure"); }, (error: unknown) => error as Error)).message)
      .toContain("does not match the sha512");
    writeFileSync(fixturePnpmTarball(h.paths, PIN.version), GOOD, { mode: 0o600 });
    const argv = await ensurePrivatePnpm(PIN, provision(h, fakeNpm(GOOD, calls), { fixtureHome: h.home }));
    expect(argv[1]).toContain(`pnpm-11.20.0-${PIN.sha512}`);
    expect(calls).toHaveLength(0);
  });
});

describe("the build PATH's pnpm launcher", () => {
  it("makes top-level and nested pnpm calls run the selected pnpm, not one next to Node", async () => {
    const h = host();
    // A different pnpm next to the recorded Node: the one a bare PATH lookup would find first.
    writeFileSync(join(h.root, "runtime", "bin", "pnpm"), "#!/bin/sh\necho 9.0.0\n", { mode: 0o755 });
    const argv = await ensurePrivatePnpm(PIN, provision(h, fakeNpm(GOOD, [])));
    // What an interrupted (killed) runner left behind is cleared by the next one.
    for (const stale of [".launcher-op-killed00", ".staging-abc123"]) mkdirSync(join(h.paths.directory, "tools", stale, "nested"), { recursive: true });
    const launcher = await writePnpmLauncher(h.paths, "op-0123456789", argv);
    expect(readdirSync(launcher)).toEqual(["pnpm"]);
    expect(toolsEntries(h)).toEqual([".launcher-op-0123456789", `pnpm-11.20.0-${PIN.sha512}`]);
    const env = buildChildEnvironment({ tools: { node: h.node } }, h.home, launcher);
    expect(env.PATH?.split(":")[0]).toBe(launcher);
    const run = async (command: string) => (await runBoundedProcess("/bin/sh", ["-c", command], { cwd: h.root, env, timeoutMs: 30_000, maxOutputBytes: 4_096 })).stdout.trim();
    expect(await run("pnpm --version")).toBe("11.20.0");
    // `run build` itself starts a nested `pnpm --version` through PATH, as the root build does.
    expect(await run("pnpm run build")).toBe("top:11.20.0\nnested:11.20.0");
    await removePnpmLauncher(h.paths, "op-0123456789");
    expect(existsSync(launcher)).toBe(false);
  });

  it("keeps the selected pnpm through a real `pnpm run build` lifecycle, even with another pnpm beside Node", async (context) => {
    const h = host();
    const real = await realPnpm(h.root);
    if (real === undefined) {
      context.skip("no real pnpm (not a shim) as npm_execpath, beside Node, or in /opt/homebrew/bin or /usr/local/bin");
      return;
    }
    // The Node directory holds a different pnpm (what the fixture harness caught running nested builds).
    writeFileSync(join(h.root, "runtime", "bin", "pnpm"), "#!/bin/sh\necho 9.0.0\n", { mode: 0o755 });
    const workspace = lifecycleWorkspace(h.root, join(h.root, "runtime", "bin"));
    const launcher = await writePnpmLauncher(h.paths, "op-0123456789", real.argv);
    const env: Record<string, string> = { ...buildChildEnvironment({ tools: { node: h.node } }, h.home, launcher), npm_config_update_notifier: "false" };
    // Exactly what the runner starts: the selected pnpm's `run build` with the build environment.
    const run = (environment: Record<string, string>) => spawnSync(real.argv[0]!, [...real.argv.slice(1), "run", "build"], {
      cwd: workspace.root, env: environment, encoding: "utf8", timeout: 60_000,
    });
    const built = run(env);
    expect(built.status, built.stderr + built.stdout).toBe(0);
    const records = workspace.records();
    expect(records.map((record) => record.label)).toEqual(["top", "app", "web", "webapp"]);
    // The root script's, the recursive build's, the web build's and its webapp's bare `pnpm`.
    for (const record of records) expect(record, record.label).toMatchObject({ lookup: real.version });
    for (const record of records.slice(1)) expect(record.runner, record.label).toBe(real.entry);
    // Control: without the launcher variable the provenance script runs Node's pnpm for the recursive build.
    workspace.reset();
    const { [PNPM_LAUNCHER_ENV]: _launcher, ...withoutVariable } = env;
    const bypassed = run(withoutVariable);
    expect(bypassed.status).toBe(0);
    expect(bypassed.stdout).toContain("9.0.0");
    expect(workspace.records().map((record) => record.label)).toEqual(["top"]);
  }, 120_000);

  it("refuses a relative or control-character argv", async () => {
    const h = host();
    await expect(writePnpmLauncher(h.paths, "op-0123456789", ["pnpm"])).rejects.toBeInstanceOf(PnpmToolchainError);
    await expect(writePnpmLauncher(h.paths, "op-0123456789", ["/opt/example/pnpm\nrm"])).rejects.toBeInstanceOf(PnpmToolchainError);
  });
});
