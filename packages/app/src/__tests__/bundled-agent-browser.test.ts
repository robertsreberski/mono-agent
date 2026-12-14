import { createHash } from "node:crypto";
import { chmod, link, lstat, mkdir, readFile, rename, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bundledAgentBrowserPin, defaultBundledAgentBrowserAppRoot, libcFromElf, locateBundledAgentBrowser,
  type BundledAgentBrowser, type BundledAgentBrowserOptions,
} from "../request-tools/bundled-agent-browser.js";
import {
  BUNDLED_AGENT_BROWSER_PINS, BUNDLED_AGENT_BROWSER_VERSION, type BundledAgentBrowserPin,
} from "../service/managed-runtime/agent-browser-placement.js";
import { settingsPathTrust } from "../setup/settings-path-trust.js";
import { trustedTestScratch } from "./trusted-test-scratch.js";

// Every fixture is inert: synthetic bytes pinned by the test itself, never
// executed, under owner-private scratch. No real package or binary is read.
const NAME = "@agent-browser/cli-darwin-arm64";
const APP_VERSION = "0.0.0-fixture";
const host = { platform: "darwin", arch: "arm64" } as const;
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const BYTES = Buffer.from("#!/bin/sh\n# Fictional agent-browser stand-in. Never executed.\nexit 97\n");
const OTHER = Buffer.from("#!/bin/sh\n# Fictional agent-browser stand-in. Never executed.\nexit 98\n");
const pin: BundledAgentBrowserPin = { target: "darwin-arm64", platform: "darwin", arch: "arm64", packageName: NAME,
  version: BUNDLED_AGENT_BROWSER_VERSION, size: BYTES.length, sha256: sha(BYTES) };
const CLI_SLOT = `@agent-browser+cli-darwin-arm64@${BUNDLED_AGENT_BROWSER_VERSION}`;
const APP_SLOT = `@mono-agent+app@${APP_VERSION}`;
const MANAGED_SEGMENT = `0001--agent-browser-cli-darwin-arm64-${BUNDLED_AGENT_BROWSER_VERSION}`;

let root: string;
beforeEach(() => { root = trustedTestScratch("bundled-agent-browser-"); });
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { force: true, recursive: true });
});

const locate = (appRoot: string, extra: Partial<BundledAgentBrowserOptions> = {}) =>
  locateBundledAgentBrowser({ appRoot, host, pins: [pin], ...extra });
/** The recheck before a launch: a fresh location must name the same executable with the same evidence. */
const bundledAgentBrowserUnchanged = async (selected: Extract<BundledAgentBrowser, { kind: "valid" }>, options: BundledAgentBrowserOptions) => {
  const current = await locateBundledAgentBrowser(options);
  return current.kind === "valid" && current.path === selected.path && current.evidence === selected.evidence;
};
const valid = (result: BundledAgentBrowser) => {
  if (result.kind !== "valid") throw new Error(`Expected a valid copy, got ${JSON.stringify(result)}`);
  return result;
};
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/** A minimal synthetic ELF64 image: header, program headers and an optional interpreter path. */
function elf(options: { readonly interp: string | null; readonly interpreters?: number; readonly elfClass?: number; readonly byteOrder?: number;
  readonly magic?: number; readonly entrySize?: number; readonly programHeaders?: number; readonly terminated?: boolean }): Buffer {
  const entrySize = options.entrySize ?? 56;
  const interpreters = options.interp === null ? 0 : options.interpreters ?? 1;
  const count = options.programHeaders ?? Math.max(2, interpreters + 1);
  const path = options.interp === null ? Buffer.alloc(0) : Buffer.from(`${options.interp}${options.terminated === false ? "" : "\0"}`, "latin1");
  const pathOffset = 64 + count * 56;
  const bytes = Buffer.alloc(pathOffset + path.length);
  bytes.writeUInt32BE(options.magic ?? 0x7f454c46, 0);
  bytes[4] = options.elfClass ?? 2;
  bytes[5] = options.byteOrder ?? 1;
  bytes[6] = 1;
  bytes.writeBigUInt64LE(64n, 32);
  bytes.writeUInt16LE(entrySize, 54);
  bytes.writeUInt16LE(count, 56);
  for (let index = 0; index < Math.min(count, 64); index++) {
    const at = 64 + index * 56;
    const interp = index >= 1 && index <= interpreters;
    bytes.writeUInt32LE(interp ? 3 : 1, at);
    if (interp) {
      bytes.writeBigUInt64LE(BigInt(pathOffset), at + 8);
      bytes.writeBigUInt64LE(BigInt(path.length), at + 32);
    }
  }
  path.copy(bytes, pathOffset);
  return bytes;
}

async function writeApp(dir: string, declared: string | null = BUNDLED_AGENT_BROWSER_VERSION, extra: Record<string, unknown> = {}) {
  await mkdir(dir, { recursive: true, mode: 0o755 });
  await writeFile(join(dir, "package.json"), json({ name: "@mono-agent/app", version: APP_VERSION, type: "module",
    ...(declared === null ? {} : { optionalDependencies: { [NAME]: declared } }), ...extra }), { mode: 0o644 });
  return dir;
}
async function writeCli(dir: string, options: { readonly manifest?: Record<string, unknown>; readonly bytes?: Buffer; readonly mode?: number } = {}) {
  await mkdir(join(dir, "bin"), { recursive: true, mode: 0o755 });
  await writeFile(join(dir, "package.json"), json({ name: NAME, version: BUNDLED_AGENT_BROWSER_VERSION, os: ["darwin"], cpu: ["arm64"],
    files: ["bin/agent-browser"], preferUnplugged: true, ...options.manifest }), { mode: 0o644 });
  const bin = join(dir, "bin", "agent-browser");
  await writeFile(bin, options.bytes ?? BYTES, { mode: 0o755 });
  await chmod(bin, options.mode ?? 0o755);
  return bin;
}
async function linkDir(target: string, at: string) {
  await mkdir(dirname(at), { recursive: true, mode: 0o755 });
  await symlink(relative(dirname(at), target), at, "dir");
}

/** npm global install of the app itself: global style nests its dependencies. */
async function npmNested() {
  const app = await writeApp(join(root, "npm-global", "lib", "node_modules", "@mono-agent", "app"));
  const cli = join(app, "node_modules", "@agent-browser", "cli-darwin-arm64");
  return { app, cli, bin: await writeCli(cli) };
}
/** The installer's global `create-mono-agent`: npm flattens the app's dependencies beside it. */
async function installerSibling() {
  const wrapper = join(root, "cli", "release", "npm", "lib", "node_modules", "create-mono-agent");
  await mkdir(wrapper, { recursive: true, mode: 0o755 });
  await writeFile(join(wrapper, "package.json"), json({ name: "create-mono-agent", version: APP_VERSION,
    dependencies: { "@mono-agent/app": APP_VERSION } }), { mode: 0o644 });
  const app = await writeApp(join(wrapper, "node_modules", "@mono-agent", "app"));
  const cli = join(wrapper, "node_modules", "@agent-browser", "cli-darwin-arm64");
  return { wrapper, app, cli, bin: await writeCli(cli) };
}
/** A local npm project or npx cache with the app as a transitive dependency, recorded by npm's hidden lockfile. */
async function hoistedSibling(edit: (packages: Record<string, unknown>) => void = () => undefined, projectDependencies: Record<string, string> = { "create-mono-agent": APP_VERSION }) {
  const project = join(root, "project");
  await mkdir(join(project, "node_modules"), { recursive: true, mode: 0o755 });
  await writeFile(join(project, "package.json"), json({ name: "example-project", private: true, dependencies: projectDependencies }), { mode: 0o644 });
  const packages: Record<string, unknown> = {
    "": { name: "example-project", dependencies: projectDependencies },
    [`node_modules/${NAME}`]: { version: BUNDLED_AGENT_BROWSER_VERSION, cpu: ["arm64"], os: ["darwin"], optional: true },
    "node_modules/@mono-agent/app": { version: APP_VERSION, optionalDependencies: { [NAME]: BUNDLED_AGENT_BROWSER_VERSION } },
    "node_modules/create-mono-agent": { version: APP_VERSION, dependencies: { "@mono-agent/app": APP_VERSION } },
  };
  edit(packages);
  await writeFile(join(project, "node_modules", ".package-lock.json"), json({ name: "example-project", lockfileVersion: 3, requires: true, packages }), { mode: 0o644 });
  const app = await writeApp(join(project, "node_modules", "@mono-agent", "app"));
  const cli = join(project, "node_modules", "@agent-browser", "cli-darwin-arm64");
  return { project, app, cli, bin: await writeCli(cli) };
}
/** A promoted managed runtime: the app links into its own store and the private lock records the edge. */
async function managed(segment = MANAGED_SEGMENT) {
  const runtime = join(root, "runtimes", "agent", APP_VERSION, "darwin-arm64-abi-137", `closure-${segment}`);
  const app = await writeApp(join(runtime, "node_modules", "@mono-agent", "app"));
  const store = join(runtime, "node_modules", ".mono-agent-store", segment, "package");
  const bin = await writeCli(store);
  const cli = join(app, "node_modules", "@agent-browser", "cli-darwin-arm64");
  await linkDir(store, cli);
  await writeManagedLock(runtime, segment);
  return { runtime, app, cli, store, bin };
}
async function writeManagedLock(runtime: string, segment = MANAGED_SEGMENT, cliVersion = BUNDLED_AGENT_BROWSER_VERSION) {
  await writeFile(join(runtime, "package-lock.json"), json({ name: "mono-agent-managed-runtime", version: "0.0.0", lockfileVersion: 3, requires: true, packages: {
    "": { name: "mono-agent-managed-runtime", version: "0.0.0", private: true },
    "node_modules/@mono-agent/app": { name: "@mono-agent/app", version: APP_VERSION, dependencies: { [NAME]: cliVersion } },
    [`node_modules/.mono-agent-store/${segment}/package`]: { name: NAME, version: cliVersion, dependencies: {} },
  } }), { mode: 0o600 });
}
/** A pnpm project depending on the app: its dependencies are links inside the app's own slot. */
async function pnpmConsumer() {
  const project = join(root, "pnpm-project");
  const store = join(project, "node_modules", ".pnpm");
  const app = await writeApp(join(store, APP_SLOT, "node_modules", "@mono-agent", "app"));
  const real = join(store, CLI_SLOT, "node_modules", "@agent-browser", "cli-darwin-arm64");
  const bin = await writeCli(real);
  const cli = join(store, APP_SLOT, "node_modules", "@agent-browser", "cli-darwin-arm64");
  await linkDir(real, cli);
  const top = join(project, "node_modules", "@mono-agent", "app");
  await linkDir(app, top);
  return { project, store, app, cli, real, bin, top };
}
/** A pnpm workspace checkout: the package's own node_modules links into the workspace store. */
async function pnpmWorkspace() {
  const workspace = join(root, "workspace");
  const app = await writeApp(join(workspace, "packages", "app"));
  const real = join(workspace, "node_modules", ".pnpm", CLI_SLOT, "node_modules", "@agent-browser", "cli-darwin-arm64");
  const bin = await writeCli(real);
  const cli = join(app, "node_modules", "@agent-browser", "cli-darwin-arm64");
  await linkDir(real, cli);
  return { workspace, app, cli, real, bin };
}

describe("pins and host gates", () => {
  it("pins exactly the four official 0.45.0 platform executables", () => {
    expect(BUNDLED_AGENT_BROWSER_VERSION).toBe("0.45.0");
    expect(BUNDLED_AGENT_BROWSER_PINS.map(({ target, platform, arch, libc, packageName, version, size, sha256 }) =>
      [target, platform, arch, libc ?? null, packageName, version, size, sha256])).toEqual([
      ["darwin-arm64", "darwin", "arm64", null, "@agent-browser/cli-darwin-arm64", "0.45.0", 20_087_232, "bdd665cddefcc61488e0ffe383d7aee33d47b7a6b5b36dc75ae10d1e827826f7"],
      ["darwin-x64", "darwin", "x64", null, "@agent-browser/cli-darwin-x64", "0.45.0", 22_157_960, "4696167af4c90394c1cd1da78d461f39bd074d3e0d686ac57cf67b29e28b2171"],
      ["linux-x64-gnu", "linux", "x64", "glibc", "@agent-browser/cli-linux-x64-gnu", "0.45.0", 23_180_784, "5eff2baaabb337ec728e4571ccfb228ad1fb6babce529fcaf7a6062fcdec6087"],
      ["linux-arm64-gnu", "linux", "arm64", "glibc", "@agent-browser/cli-linux-arm64-gnu", "0.45.0", 20_192_928, "dcdab91ae7ce8ee3bd6a189e3e5ce41b8f713e4b07c25cb18506b984960cd224"],
    ]);
    expect(Object.isFrozen(BUNDLED_AGENT_BROWSER_PINS)).toBe(true);
  });

  it("maps only supported platform, architecture and glibc hosts, without probing libc off Linux", () => {
    const glibc = vi.fn(() => "glibc" as const);
    const other = vi.fn(() => "other" as const);
    expect(bundledAgentBrowserPin({ platform: "darwin", arch: "arm64", libc: glibc })?.target).toBe("darwin-arm64");
    expect(bundledAgentBrowserPin({ platform: "darwin", arch: "x64", libc: glibc })?.target).toBe("darwin-x64");
    expect(glibc).not.toHaveBeenCalled();
    expect(bundledAgentBrowserPin({ platform: "linux", arch: "x64", libc: glibc })?.target).toBe("linux-x64-gnu");
    expect(bundledAgentBrowserPin({ platform: "linux", arch: "arm64", libc: glibc })?.target).toBe("linux-arm64-gnu");
    // musl or unknown libc, even with a forced gnu install, has no copy.
    expect(bundledAgentBrowserPin({ platform: "linux", arch: "x64", libc: other })).toBeUndefined();
    for (const [platform, arch] of [["win32", "x64"], ["win32", "arm64"], ["darwin", "ia32"], ["linux", "ia32"], ["linux", "riscv64"], ["freebsd", "x64"], ["android", "arm64"]] as const) {
      expect(bundledAgentBrowserPin({ platform, arch, libc: glibc })).toBeUndefined();
    }
    // A malformed table entry (Linux without its libc constraint) is never used.
    expect(bundledAgentBrowserPin({ platform: "linux", arch: "x64", libc: glibc }, [{ ...BUNDLED_AGENT_BROWSER_PINS[2]!, libc: undefined } as unknown as BundledAgentBrowserPin])).toBeUndefined();
  });

  it("reads glibc only from the executable's own glibc program interpreter, within bounds", () => {
    const from = (bytes: Buffer) => libcFromElf((offset, length) => bytes.subarray(offset, offset + length));
    for (const interp of ["/lib64/ld-linux-x86-64.so.2", "/lib/ld-linux-aarch64.so.1", "/nix/store/example-glibc-2.39/lib/ld-linux-x86-64.so.2"]) {
      expect(from(elf({ interp }))).toBe("glibc");
    }
    for (const interp of ["/lib/ld-musl-x86_64.so.1", "/lib/ld-musl-aarch64.so.1", "/lib/ld-linux.so.2", "/lib64/ld-linux-x86-64.so.2.extra", "ld-linux-x86-64.so.2", "/lib64/ld-linux-x86-64.so.2\0/x"]) {
      expect(from(elf({ interp }))).toBe("other");
    }
    const glibc = "/lib64/ld-linux-x86-64.so.2";
    for (const bytes of [
      elf({ interp: null }), // static: no interpreter
      elf({ interp: glibc, interpreters: 2 }),
      elf({ interp: glibc, elfClass: 1 }),
      elf({ interp: glibc, byteOrder: 2 }),
      elf({ interp: glibc, magic: 0x7f454c47 }),
      elf({ interp: glibc, entrySize: 32 }),
      elf({ interp: glibc, programHeaders: 65 }),
      elf({ interp: glibc, terminated: false }),
      elf({ interp: `/${"x".repeat(300)}/ld-linux-x86-64.so.2` }),
      elf({ interp: glibc }).subarray(0, 100), // truncated program headers
      elf({ interp: glibc }).subarray(0, 40), // truncated header
      Buffer.alloc(0),
    ]) {
      expect(from(bytes)).toBe("other");
    }
    expect(libcFromElf(() => { throw new Error("unreadable"); })).toBe("other");
  });

  it("reports an unsupported host before reading anything", async () => {
    const missing = join(root, "no-such-app");
    expect(await locateBundledAgentBrowser({ appRoot: missing, host: { platform: "win32", arch: "x64" }, pins: [pin] })).toEqual({ kind: "unsupported", reason: "platform" });
    expect(await locateBundledAgentBrowser({ appRoot: missing, host: { platform: "linux", arch: "x64", libc: () => "other" } }))
      .toEqual({ kind: "unsupported", reason: "platform" });
  });

  it("refuses a forced gnu install on a non-glibc Linux host", async () => {
    const linuxPin = { ...pin, target: "linux-x64-gnu", platform: "linux", arch: "x64", libc: "glibc" } as const;
    const app = await writeApp(join(root, "lib", "node_modules", "@mono-agent", "app"));
    await writeCli(join(app, "node_modules", "@agent-browser", "cli-darwin-arm64"), { manifest: { os: ["linux"], cpu: ["x64"], libc: ["glibc"] } });
    expect(await locateBundledAgentBrowser({ appRoot: app, pins: [linuxPin], host: { platform: "linux", arch: "x64", libc: () => "other" } }))
      .toEqual({ kind: "unsupported", reason: "platform" });
  });
});

describe("app declaration", () => {
  /** The shipped manifest's exact pins, as `{ name: version }`. */
  const shippedPins = () => Object.fromEntries(BUNDLED_AGENT_BROWSER_PINS.map(({ packageName, version }) => [packageName, version]));

  it("ships exactly the four pins as optional dependencies, matching the release policy and the notices", async () => {
    expect(defaultBundledAgentBrowserAppRoot()).toBe(`${join(dirname(fileURLToPath(import.meta.url)), "..", "..")}${sep}`);
    const shipped = JSON.parse(await readFile(join(defaultBundledAgentBrowserAppRoot(), "package.json"), "utf8")) as Record<string, unknown>;
    expect(shipped.optionalDependencies).toEqual(shippedPins());
    for (const section of ["dependencies", "devDependencies", "peerDependencies"]) {
      expect(Object.keys((shipped[section] ?? {}) as object).filter((name) => name === "agent-browser" || name.startsWith("@agent-browser/")), section).toEqual([]);
    }
    // The release gate's table is the same set, version and host constraints.
    const policy = await import(new URL("../../../../scripts/release/dependency-policy.mjs", import.meta.url).href) as {
      PINNED_PLATFORM_DEPENDENCIES: { owner: string; section: string; packages: Record<string, {
        version: string; os: string; cpu: string; libc?: string; integrity: string; executable: { size: number; sha256: string } }> };
    };
    expect(policy.PINNED_PLATFORM_DEPENDENCIES).toMatchObject({ owner: "@mono-agent/app", section: "optionalDependencies" });
    const byName = (rows: (string | number | null)[][]) => rows.sort((left, right) => String(left[0]).localeCompare(String(right[0])));
    expect(byName(Object.entries(policy.PINNED_PLATFORM_DEPENDENCIES.packages).map(([name, { version, os, cpu, libc, executable }]) =>
      [name, version, os, cpu, libc ?? null, executable.size, executable.sha256])))
      .toEqual(byName(BUNDLED_AGENT_BROWSER_PINS.map(({ packageName, version, platform, arch, libc, size, sha256 }) =>
        [packageName, version, platform, arch, libc ?? null, size, sha256])));
    // The notices travel with the package and name every pinned package and embedded component.
    expect(shipped.files).toContain("THIRD_PARTY_NOTICES.md");
    const notices = await readFile(join(defaultBundledAgentBrowserAppRoot(), "THIRD_PARTY_NOTICES.md"), "utf8");
    for (const text of [...BUNDLED_AGENT_BROWSER_PINS.map(({ packageName, version }) => `${packageName}@${version}`),
      "Apache-2.0", "axe-core 4.12.1", "MPL-2.0", "Copyright (c) 2015 - 2026 Deque Systems, Inc."]) {
      expect(notices).toContain(text);
    }
  });

  it("verifies what the shipped manifest declares, finds an uninstalled copy absent, and refuses a dropped declaration", async () => {
    const shipped = await readFile(join(defaultBundledAgentBrowserAppRoot(), "package.json"));
    const app = join(root, "shipped", "node_modules", "@mono-agent", "app");
    await mkdir(app, { recursive: true, mode: 0o755 });
    await writeFile(join(app, "package.json"), shipped, { mode: 0o644 });
    // Synthetic bytes under the real darwin-arm64 pin: located and refused, never used.
    await writeCli(join(app, "node_modules", "@agent-browser", "cli-darwin-arm64"), { bytes: OTHER });
    const hostOf = (candidate: BundledAgentBrowserPin) => ({ platform: candidate.platform, arch: candidate.arch, libc: () => "glibc" as const });
    for (const candidate of BUNDLED_AGENT_BROWSER_PINS) {
      expect(await locateBundledAgentBrowser({ appRoot: app, pins: [candidate], host: hostOf(candidate) }), candidate.target)
        .toEqual(candidate.target === "darwin-arm64" ? { kind: "invalid", reason: "executable" } : { kind: "absent" });
    }
    // Without its declaration the same app is refused for that target, not "no copy".
    for (const candidate of BUNDLED_AGENT_BROWSER_PINS) {
      const { [candidate.packageName]: _dropped, ...rest } = shippedPins();
      await writeFile(join(app, "package.json"), json({ ...JSON.parse(shipped.toString("utf8")), optionalDependencies: rest }));
      expect(await locateBundledAgentBrowser({ appRoot: app, pins: [candidate], host: hostOf(candidate) }), candidate.target)
        .toEqual({ kind: "invalid", reason: "declaration" });
    }
  });

  it("trusts the app's location before reading its declaration", async () => {
    const { app } = await npmNested();
    const untrusted = join(root, "npm-global", "lib");
    await chmod(untrusted, 0o777);
    try {
      for (const declared of [null, BUNDLED_AGENT_BROWSER_VERSION]) {
        await writeApp(app, declared);
        expect(await locate(app)).toEqual({ kind: "invalid", reason: "app" });
      }
    } finally { await chmod(untrusted, 0o755); }
    expect(valid(await locate(app))).toMatchObject({ layout: "npm" });
  });

  it("never follows or accepts a linked manifest, even one that lacks the declaration", async () => {
    const { app } = await npmNested();
    const elsewhere = join(root, "elsewhere");
    await writeApp(elsewhere, null);
    await unlink(join(app, "package.json"));
    await symlink(join(elsewhere, "package.json"), join(app, "package.json"));
    expect(await locate(app)).toEqual({ kind: "invalid", reason: "app" });
    await unlink(join(app, "package.json"));
    await link(join(elsewhere, "package.json"), join(app, "package.json"));
    expect(await locate(app)).toEqual({ kind: "invalid", reason: "app" });
    await unlink(join(app, "package.json"));
    await writeApp(app, null);
    expect(await locate(app)).toEqual({ kind: "invalid", reason: "declaration" });
  });

  it("refuses a missing, foreign or inexact declaration distinctly", async () => {
    const { app, bin } = await npmNested();
    await writeFile(bin, OTHER);
    await writeApp(app, null);
    expect(await locate(app)).toEqual({ kind: "invalid", reason: "declaration" });
    for (const declared of ["^0.45.0", "0.44.0", "latest"]) {
      await writeApp(app, declared);
      expect(await locate(app)).toEqual({ kind: "invalid", reason: "declaration" });
    }
    // Only an optional dependency of the app counts as the production declaration.
    await writeApp(app, null, { dependencies: { [NAME]: "0.45.0" } });
    expect(await locate(app)).toEqual({ kind: "invalid", reason: "declaration" });
    await writeFile(join(app, "package.json"), json({ name: "@example/app", version: APP_VERSION, optionalDependencies: { [NAME]: "0.45.0" } }));
    expect(await locate(app)).toEqual({ kind: "invalid", reason: "app" });
    await writeFile(join(app, "package.json"), "{ not json");
    expect(await locate(app)).toEqual({ kind: "invalid", reason: "app" });
    await unlink(join(app, "package.json"));
    expect(await locate(app)).toEqual({ kind: "invalid", reason: "app" });
  });
});

describe("accepted layouts", () => {
  it.each([
    ["npm nested (global install of the app)", npmNested, "npm"],
    ["npm beside the app (installer's global create-mono-agent)", installerSibling, "npm"],
    ["npm beside the app (hidden lockfile)", () => hoistedSibling(), "npm"],
    ["managed runtime store link", () => managed(), "managed"],
    ["pnpm consumer slot", pnpmConsumer, "pnpm"],
    ["pnpm workspace package", pnpmWorkspace, "pnpm"],
  ] as const)("accepts %s", async (_name, build, layout) => {
    const fixture = await build();
    const result = valid(await locate(fixture.app));
    expect(result).toMatchObject({ layout, pin, path: realpathSync(fixture.bin) });
    expect(result.evidence).toContain(pin.sha256);
    // Stable on an unchanged tree: the recheck before each launch passes.
    expect(await locate(fixture.app)).toEqual(result);
    expect(await bundledAgentBrowserUnchanged(result, { appRoot: fixture.app, host, pins: [pin] })).toBe(true);
  });

  it("accepts the pnpm consumer through the project's link to the app as well", async () => {
    const { top, bin } = await pnpmConsumer();
    expect(valid(await locate(top))).toMatchObject({ layout: "pnpm", path: realpathSync(bin) });
  });

  it("prefers the app's own copy over one beside it, like Node", async () => {
    const { app, cli } = await installerSibling();
    const own = join(app, "node_modules", "@agent-browser", "cli-darwin-arm64");
    const bin = await writeCli(own);
    expect(valid(await locate(app))).toMatchObject({ layout: "npm", path: realpathSync(bin) });
    expect(cli).not.toBe(own);
  });
});

describe("absent, unsupported and invalid stay distinct", () => {
  it("reports a declared but uninstalled copy as absent", async () => {
    const app = await writeApp(join(root, "lib", "node_modules", "@mono-agent", "app"));
    expect(await locate(app)).toEqual({ kind: "absent" });
    const workspace = await writeApp(join(root, "workspace", "packages", "app"));
    await mkdir(join(workspace, "node_modules", "@agent-browser"), { recursive: true });
    expect(await locate(workspace)).toEqual({ kind: "absent" });
  });

  it("never selects a copy beside the app without installation-boundary evidence", async () => {
    // The global node_modules root holds independent global packages.
    const app = await writeApp(join(root, "npm-global", "lib", "node_modules", "@mono-agent", "app"));
    await writeCli(join(root, "npm-global", "lib", "node_modules", "@agent-browser", "cli-darwin-arm64"));
    expect(await locate(app)).toEqual({ kind: "unsupported", reason: "layout" });
    // A project that neither declares the app nor records it in npm's lockfile.
    const hoisted = await hoistedSibling((packages) => { packages[`node_modules/${NAME}`] = { version: "0.44.0", optional: true }; });
    expect(await locate(hoisted.app)).toEqual({ kind: "unsupported", reason: "layout" });
    await unlink(join(hoisted.project, "node_modules", ".package-lock.json"));
    expect(await locate(hoisted.app)).toEqual({ kind: "unsupported", reason: "layout" });
  });

  it("fails a present own entry instead of trying the copy beside the app", async () => {
    const { app } = await installerSibling();
    const own = join(app, "node_modules", "@agent-browser", "cli-darwin-arm64");
    await writeCli(own, { bytes: OTHER });
    expect(await locate(app)).toEqual({ kind: "invalid", reason: "executable" });
    await rm(own, { recursive: true });
    await symlink(join(root, "missing-package"), own);
    expect(await locate(app)).toEqual({ kind: "invalid", reason: "entry" });
    await unlink(own);
    await writeFile(own, "not a package\n", { mode: 0o644 });
    expect(await locate(app)).toEqual({ kind: "invalid", reason: "entry" });
  });

  it("fails a blocked lookup instead of treating it as absent", async () => {
    const app = await writeApp(join(root, "lib", "node_modules", "@mono-agent", "app"));
    const modules = join(app, "node_modules");
    await mkdir(modules, { mode: 0o755 });
    await chmod(modules, 0o000);
    try {
      expect(await locate(app)).toEqual({ kind: "invalid", reason: "entry" });
    } finally { await chmod(modules, 0o755); }
  });

  it("propagates cancellation rather than reporting a result", async () => {
    const { app } = await npmNested();
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    await expect(locate(app, { signal: controller.signal })).rejects.toThrow("cancelled");
  });
});

describe("placement path components", () => {
  it("refuses a blocked own placement instead of using the copy beside the app", async () => {
    const blockers: readonly [string, (path: string) => Promise<void>][] = [
      ["a file as node_modules", async (path) => { await writeFile(path, "not a directory\n", { mode: 0o644 }); }],
      ["a dangling link as node_modules", async (path) => { await symlink(join(root, "missing-modules"), path); }],
      ["a link to a directory as node_modules", async (path) => {
        const real = join(root, "linked-modules");
        await writeCli(join(real, "@agent-browser", "cli-darwin-arm64"));
        await symlink(real, path);
      }],
    ];
    for (const [name, block] of blockers) {
      const { app } = await installerSibling();
      await block(join(app, "node_modules"));
      expect([name, await locate(app)]).toEqual([name, { kind: "invalid", reason: "entry" }]);
      await rm(join(root, "cli"), { recursive: true, force: true });
      await rm(join(root, "linked-modules"), { recursive: true, force: true });
    }
  });

  it("refuses a blocked scope directory in either placement", async () => {
    const { app } = await installerSibling();
    const ownScope = join(app, "node_modules", "@agent-browser");
    await mkdir(join(app, "node_modules"), { mode: 0o755 });
    await writeFile(ownScope, "not a directory\n", { mode: 0o644 });
    expect(await locate(app)).toEqual({ kind: "invalid", reason: "entry" });
    await unlink(ownScope);
    await symlink(join(root, "missing-scope"), ownScope);
    expect(await locate(app)).toEqual({ kind: "invalid", reason: "entry" });
    await unlink(ownScope);
    // An empty own node_modules is absence there; the copy beside is still found.
    expect(valid(await locate(app))).toMatchObject({ layout: "npm" });
    const besideScope = join(dirname(dirname(app)), "@agent-browser");
    const moved = join(root, "moved-scope");
    await rename(besideScope, moved);
    await symlink(moved, besideScope);
    expect(await locate(app)).toEqual({ kind: "invalid", reason: "entry" });
    await unlink(besideScope);
    await writeFile(besideScope, "not a directory\n", { mode: 0o644 });
    expect(await locate(app)).toEqual({ kind: "invalid", reason: "entry" });
  });

  it("still accepts the package's own terminal link into the managed store or a pnpm slot", async () => {
    expect(valid(await locate((await managed()).app)).layout).toBe("managed");
    expect(valid(await locate((await pnpmWorkspace()).app)).layout).toBe("pnpm");
  });
});

describe("npm hidden lockfile resolution", () => {
  const missing = { kind: "unsupported", reason: "layout" };
  it.each([
    ["records a copy inside the app (missing now)", (packages: Record<string, unknown>) => {
      packages[`node_modules/@mono-agent/app/node_modules/${NAME}`] = { version: BUNDLED_AGENT_BROWSER_VERSION, optional: true };
    }],
    ["records a copy in the app's scope", (packages: Record<string, unknown>) => {
      packages[`node_modules/@mono-agent/node_modules/${NAME}`] = { version: BUNDLED_AGENT_BROWSER_VERSION, optional: true };
    }],
    ["records the copy as a direct, non-optional package", (packages: Record<string, unknown>) => {
      packages[`node_modules/${NAME}`] = { version: BUNDLED_AGENT_BROWSER_VERSION };
    }],
    ["lists the copy as a root dependency", (packages: Record<string, unknown>) => {
      packages[""] = { name: "example-project", optionalDependencies: { [NAME]: BUNDLED_AGENT_BROWSER_VERSION } };
    }],
    ["records the copy as a link", (packages: Record<string, unknown>) => {
      packages[`node_modules/${NAME}`] = { version: BUNDLED_AGENT_BROWSER_VERSION, optional: true, link: true, resolved: "../vendor" };
    }],
    ["records the app as a link", (packages: Record<string, unknown>) => {
      packages["node_modules/@mono-agent/app"] = { link: true, resolved: "../app", version: APP_VERSION, optionalDependencies: { [NAME]: BUNDLED_AGENT_BROWSER_VERSION } };
    }],
    ["records another app version", (packages: Record<string, unknown>) => {
      packages["node_modules/@mono-agent/app"] = { version: "0.0.1", optionalDependencies: { [NAME]: BUNDLED_AGENT_BROWSER_VERSION } };
    }],
    ["records no app dependency on the copy", (packages: Record<string, unknown>) => {
      packages["node_modules/@mono-agent/app"] = { version: APP_VERSION };
    }],
    ["records no app at all", (packages: Record<string, unknown>) => { delete packages["node_modules/@mono-agent/app"]; }],
  ])("refuses a lockfile that %s", async (_name, edit) => {
    const { app } = await hoistedSibling(edit);
    expect(await locate(app)).toEqual(missing);
  });

  it("lets a present lockfile decide even when the project declares the app", async () => {
    const declared = { "@mono-agent/app": APP_VERSION };
    const contradicted = await hoistedSibling((packages) => {
      packages[`node_modules/@mono-agent/app/node_modules/${NAME}`] = { version: BUNDLED_AGENT_BROWSER_VERSION, optional: true };
    }, declared);
    expect(await locate(contradicted.app)).toEqual(missing);
    await writeFile(join(contradicted.project, "node_modules", ".package-lock.json"), "{ not json");
    expect(await locate(contradicted.app)).toEqual(missing);
    // Without any lockfile, the owner's declaration is the evidence.
    await unlink(join(contradicted.project, "node_modules", ".package-lock.json"));
    expect(valid(await locate(contradicted.app))).toMatchObject({ layout: "npm" });
  });

  it("does not adopt a separately installed global sibling of a globally installed app", async () => {
    // npm global root: independent top-level packages; the app's own copy was nested and is gone.
    const modules = join(root, "npm-global", "lib", "node_modules");
    const app = await writeApp(join(modules, "@mono-agent", "app"));
    await writeCli(join(modules, "@agent-browser", "cli-darwin-arm64"));
    expect(await locate(app)).toEqual(missing);
    await writeFile(join(modules, ".package-lock.json"), json({ lockfileVersion: 3, packages: {
      "node_modules/@mono-agent/app": { version: APP_VERSION, optionalDependencies: { [NAME]: BUNDLED_AGENT_BROWSER_VERSION } },
      [`node_modules/@mono-agent/app/node_modules/${NAME}`]: { version: BUNDLED_AGENT_BROWSER_VERSION, optional: true },
      [`node_modules/${NAME}`]: { version: BUNDLED_AGENT_BROWSER_VERSION },
    } }), { mode: 0o644 });
    expect(await locate(app)).toEqual(missing);
  });
});

describe("never consults other locations", () => {
  it("ignores stray copies in ancestors, NODE_PATH, home folders, PATH and the working directory", async () => {
    const app = await writeApp(join(root, "deep", "lib", "node_modules", "@mono-agent", "app"));
    // Two levels up: Node would find it, the locator never looks there.
    await writeCli(join(root, "deep", "node_modules", "@agent-browser", "cli-darwin-arm64"));
    await writeCli(join(root, "node_modules", "@agent-browser", "cli-darwin-arm64"));
    const nodePath = join(root, "node-path");
    await writeCli(join(nodePath, "@agent-browser", "cli-darwin-arm64"));
    const home = join(root, "home");
    await writeCli(join(home, ".node_modules", "@agent-browser", "cli-darwin-arm64"));
    await writeCli(join(home, ".node_libraries", "@agent-browser", "cli-darwin-arm64"));
    const cwd = join(root, "cwd");
    await writeCli(join(cwd, "node_modules", "@agent-browser", "cli-darwin-arm64"));
    const bin = join(root, "path-bin");
    await mkdir(bin, { mode: 0o755 });
    await writeFile(join(bin, "agent-browser"), BYTES, { mode: 0o755 });
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
    const saved = { NODE_PATH: process.env.NODE_PATH, HOME: process.env.HOME, PATH: process.env.PATH };
    try {
      Object.assign(process.env, { NODE_PATH: nodePath, HOME: home, PATH: bin });
      expect(await locate(app)).toEqual({ kind: "absent" });
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("does not follow npm hoisting past the node_modules that contains the app", async () => {
    // A nested app with the copy hoisted to the project root is unsupported by design.
    const project = join(root, "conflict");
    const app = await writeApp(join(project, "node_modules", "create-mono-agent", "node_modules", "@mono-agent", "app"));
    await writeCli(join(project, "node_modules", "@agent-browser", "cli-darwin-arm64"));
    expect(await locate(app)).toEqual({ kind: "absent" });
  });
});

describe("links and boundaries", () => {
  it("refuses an own link outside the managed store or the containing pnpm project", async () => {
    const { app } = await npmNested();
    const own = join(app, "node_modules", "@agent-browser", "cli-darwin-arm64");
    await rm(own, { recursive: true });
    const elsewhere = join(root, "elsewhere", "cli-darwin-arm64");
    await writeCli(elsewhere);
    await linkDir(elsewhere, own);
    expect(await locate(app)).toEqual({ kind: "invalid", reason: "layout" });
    // A pnpm-shaped slot that belongs to an unrelated project is still outside.
    await unlink(own);
    const foreign = join(root, "other-project", "node_modules", ".pnpm", CLI_SLOT, "node_modules", "@agent-browser", "cli-darwin-arm64");
    await writeCli(foreign);
    await linkDir(foreign, own);
    expect(await locate(app)).toEqual({ kind: "invalid", reason: "layout" });
  });

  it("refuses a pnpm link to any other slot or store", async () => {
    const { app, cli, workspace } = await pnpmWorkspace();
    const older = join(workspace, "node_modules", ".pnpm", "@agent-browser+cli-darwin-arm64@0.44.0", "node_modules", "@agent-browser", "cli-darwin-arm64");
    await writeCli(older);
    await unlink(cli);
    await linkDir(older, cli);
    expect(await locate(app)).toEqual({ kind: "invalid", reason: "layout" });
    const consumer = await pnpmConsumer();
    await unlink(consumer.cli);
    const outside = join(root, "elsewhere", ".pnpm", CLI_SLOT, "node_modules", "@agent-browser", "cli-darwin-arm64");
    await writeCli(outside);
    await linkDir(outside, consumer.cli);
    expect(await locate(consumer.app)).toEqual({ kind: "invalid", reason: "layout" });
  });

  it("requires the managed runtime's own store entry and lock record", async () => {
    const fixture = await managed();
    await writeManagedLock(fixture.runtime, MANAGED_SEGMENT, "0.44.0");
    expect(await locate(fixture.app)).toEqual({ kind: "invalid", reason: "boundary" });
    await chmod(join(fixture.runtime, "package-lock.json"), 0o620);
    expect(await locate(fixture.app)).toEqual({ kind: "invalid", reason: "boundary" });
    await unlink(join(fixture.runtime, "package-lock.json"));
    expect(await locate(fixture.app)).toEqual({ kind: "invalid", reason: "boundary" });
    // A store entry named for another version is not the pinned package.
    const wrong = await managed(`0002--agent-browser-cli-darwin-arm64-0.44.0`);
    expect(await locate(wrong.app)).toEqual({ kind: "invalid", reason: "layout" });
  });

  it("refuses an executable that resolves outside its package", async () => {
    const { app, bin } = await npmNested();
    const elsewhere = await writeCli(join(root, "elsewhere", "cli"));
    await unlink(bin);
    await symlink(elsewhere, bin);
    expect(await locate(app)).toEqual({ kind: "invalid", reason: "layout" });
  });

  it("refuses a copy beside the app that is itself a link", async () => {
    const { wrapper, app, cli } = await installerSibling();
    await rm(cli, { recursive: true });
    const elsewhere = join(wrapper, "vendor", "cli-darwin-arm64");
    await writeCli(elsewhere);
    await linkDir(elsewhere, cli);
    expect(await locate(app)).toEqual({ kind: "invalid", reason: "layout" });
  });
});

describe("package metadata", () => {
  it.each([
    ["another package name", { name: "@agent-browser/cli-darwin-x64" }],
    ["another version", { version: "0.44.0" }],
    ["another platform", { os: ["linux"] }],
    ["another architecture", { cpu: ["x64"] }],
    ["extra platforms", { os: ["darwin", "linux"] }],
    ["a libc constraint on macOS", { libc: ["glibc"] }],
  ])("refuses %s", async (_name, manifest) => {
    const { app, cli } = await npmNested();
    await writeCli(cli, { manifest });
    expect(await locate(app)).toEqual({ kind: "invalid", reason: "metadata" });
  });

  it("reads the manifest only as a private, bounded, single-link regular file", async () => {
    const { app, cli } = await npmNested();
    const manifest = join(cli, "package.json");
    await chmod(manifest, 0o664);
    expect(await locate(app)).toEqual({ kind: "invalid", reason: "metadata" });
    await chmod(manifest, 0o644);
    await link(manifest, join(root, "manifest-twin"));
    expect(await locate(app)).toEqual({ kind: "invalid", reason: "metadata" });
    await unlink(join(root, "manifest-twin"));
    const original = await readFile(manifest);
    await rename(manifest, join(root, "manifest-moved"));
    await writeFile(join(root, "manifest-target"), original, { mode: 0o644 });
    await symlink(join(root, "manifest-target"), manifest);
    expect(await locate(app)).toEqual({ kind: "invalid", reason: "metadata" });
    await unlink(manifest);
    await writeFile(manifest, json({ name: NAME, version: "0.45.0", os: ["darwin"], cpu: ["arm64"], padding: "x".repeat(70 * 1024) }), { mode: 0o644 });
    expect(await locate(app)).toEqual({ kind: "invalid", reason: "metadata" });
  });
});

describe("pinned executable trust", () => {
  it.each([
    ["different bytes of the pinned size", { bytes: OTHER }],
    ["a different size", { bytes: Buffer.concat([BYTES, Buffer.from("\n")]) }],
    ["no execute bit", { mode: 0o644 }],
    ["group write", { mode: 0o775 }],
    ["setuid", { mode: 0o4755 }],
  ])("refuses %s", async (_name, options) => {
    const { app, cli } = await npmNested();
    await writeCli(cli, options);
    expect(await locate(app)).toEqual({ kind: "invalid", reason: "executable" });
  });

  it("never excepts a second hard link, including a pnpm store import", async () => {
    const nested = await npmNested();
    await link(nested.bin, join(root, "twin"));
    expect(await locate(nested.app)).toEqual({ kind: "invalid", reason: "executable" });
    const consumer = await pnpmConsumer();
    await mkdir(join(root, "content-store"), { mode: 0o755 });
    await link(consumer.bin, join(root, "content-store", "agent-browser"));
    expect(await locate(consumer.app)).toEqual({ kind: "invalid", reason: "executable" });
  });

  it("refuses an untrusted directory anywhere in the chain", async () => {
    const { app, cli, bin } = await npmNested();
    await chmod(cli, 0o775);
    expect(await locate(app)).toEqual({ kind: "invalid", reason: "entry" });
    await chmod(cli, 0o755);
    await chmod(dirname(bin), 0o777);
    expect(await locate(app)).toEqual({ kind: "invalid", reason: "executable" });
    await chmod(dirname(bin), 0o755);
    // A foreign owner (via the fixture ownership seam) is refused too.
    const foreign = ((path: string) => lstat(path).then((value) => path === cli ? Object.assign(value, { uid: 4242 }) : value)) as typeof lstat;
    expect(await locate(app, { stat: foreign })).toEqual({ kind: "invalid", reason: "entry" });
    expect(valid(await locate(app))).toMatchObject({ layout: "npm" });
  });

  it("keeps the pinned attestation strict while its evidence matches ordinary executable trust", async () => {
    const { bin } = await npmNested();
    const trust = settingsPathTrust();
    const pinned = await trust.attestPinnedExecutable(bin, pin);
    expect(pinned).toEqual(await trust.attest(bin, "executable"));
    for (const wrong of [{ ...pin, sha256: sha(OTHER) }, { ...pin, size: pin.size + 1 }, { ...pin, sha256: pin.sha256.toUpperCase() }, { ...pin, sha256: "" }, { ...pin, size: 0 }]) {
      await expect(trust.attestPinnedExecutable(bin, wrong)).rejects.toThrow("Unsafe or missing settings path.");
    }
    await link(bin, join(root, "twin"));
    await expect(trust.attestPinnedExecutable(bin, pin)).rejects.toThrow("Unsafe or missing settings path.");
  });
});

describe("drift between locating and each launch", () => {
  it("changes the evidence or refuses when anything in the binding changes", async () => {
    const fixture = await managed();
    const selected = valid(await locate(fixture.app));
    const unchanged = () => bundledAgentBrowserUnchanged(selected, { appRoot: fixture.app, host, pins: [pin] });
    expect(await unchanged()).toBe(true);
    // Metadata only: same bytes, new timestamps.
    await utimes(fixture.bin, new Date(2030, 0, 2), new Date(2030, 0, 2));
    expect(await unchanged()).toBe(false);
    const touched = valid(await locate(fixture.app));
    // A rewritten lock with the same records.
    const lock = join(fixture.runtime, "package-lock.json");
    await writeManagedLock(fixture.runtime);
    await utimes(lock, new Date(2030, 0, 3), new Date(2030, 0, 3));
    expect(await bundledAgentBrowserUnchanged(touched, { appRoot: fixture.app, host, pins: [pin] })).toBe(false);
    // Retarget the link to an identical second store entry.
    const current = valid(await locate(fixture.app));
    const second = join(fixture.runtime, "node_modules", ".mono-agent-store", `0002--agent-browser-cli-darwin-arm64-${BUNDLED_AGENT_BROWSER_VERSION}`, "package");
    await writeCli(second);
    await writeManagedLock(fixture.runtime, `0002--agent-browser-cli-darwin-arm64-${BUNDLED_AGENT_BROWSER_VERSION}`);
    await unlink(fixture.cli);
    await linkDir(second, fixture.cli);
    const moved = valid(await locate(fixture.app));
    expect(moved.path).not.toBe(current.path);
    expect(await bundledAgentBrowserUnchanged(current, { appRoot: fixture.app, host, pins: [pin] })).toBe(false);
    // Same-size different bytes behind the selection.
    await writeFile(join(second, "bin", "agent-browser"), OTHER);
    expect(await locate(fixture.app)).toEqual({ kind: "invalid", reason: "executable" });
    expect(await bundledAgentBrowserUnchanged(moved, { appRoot: fixture.app, host, pins: [pin] })).toBe(false);
  });

  it("refuses a selection that changes while it is being attested", async () => {
    const { app, bin } = await installerSibling();
    const own = join(app, "node_modules", "@agent-browser", "cli-darwin-arm64");
    // The app gains its own entry while the copy beside it is being read.
    let raced = false;
    const racing = (async (path: string) => {
      if (path === bin && !raced) { raced = true; await mkdir(own, { recursive: true, mode: 0o755 }); }
      return await lstat(path);
    }) as typeof lstat;
    expect(await locate(app, { stat: racing })).toEqual({ kind: "invalid", reason: "changed" });
    expect(raced).toBe(true);
  });

  it.each(["dependencies", "optionalDependencies", "devDependencies", "peerDependencies"])(
    "drops a lockless installer sibling as soon as the owner declares it in %s", async (section) => {
      const { wrapper, app, bin } = await installerSibling();
      const selected = valid(await locate(app));
      expect(selected.path).toBe(realpathSync(bin));
      const owner: Record<string, Record<string, string>> = { dependencies: { "@mono-agent/app": APP_VERSION } };
      owner[section] = { ...owner[section], [NAME]: BUNDLED_AGENT_BROWSER_VERSION };
      await writeFile(join(wrapper, "package.json"), json(owner));
      expect(await bundledAgentBrowserUnchanged(selected, { appRoot: app, host, pins: [pin] })).toBe(false);
      expect(await locate(app)).toEqual({ kind: "unsupported", reason: "layout" });
    });

  it("drops the copy beside the app as soon as the app gains its own", async () => {
    const { app } = await installerSibling();
    const beside = valid(await locate(app));
    const own = await writeCli(join(app, "node_modules", "@agent-browser", "cli-darwin-arm64"));
    expect(await bundledAgentBrowserUnchanged(beside, { appRoot: app, host, pins: [pin] })).toBe(false);
    expect(valid(await locate(app)).path).toBe(realpathSync(own));
  });

  it("changes the evidence when the app manifest or package manifest is replaced", async () => {
    const { app, cli } = await npmNested();
    let selected = valid(await locate(app));
    const replace = async (path: string) => {
      const bytes = await readFile(path);
      await writeFile(`${path}.next`, bytes, { mode: 0o644 });
      await rename(`${path}.next`, path);
    };
    await replace(join(cli, "package.json"));
    expect(await bundledAgentBrowserUnchanged(selected, { appRoot: app, host, pins: [pin] })).toBe(false);
    selected = valid(await locate(app));
    await replace(join(app, "package.json"));
    expect(await bundledAgentBrowserUnchanged(selected, { appRoot: app, host, pins: [pin] })).toBe(false);
  });
});
