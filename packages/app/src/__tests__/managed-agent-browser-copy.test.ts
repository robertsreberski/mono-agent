import { createHash } from "node:crypto";
import { chmod, link, lstat, mkdir, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveBrowserCommand, webFetchBrowserCommand } from "../request-tools/browser-command.js";
import {
  BUNDLED_AGENT_BROWSER_VERSION, locateBundledAgentBrowser, type BundledAgentBrowserPin,
} from "../request-tools/bundled-agent-browser.js";
import { captureExecutionClosure, materializeExactExecutionClosure } from "../service/managed-runtime/source-closure.js";
import { trustedTestScratch } from "./trusted-test-scratch.js";

// The managed runtime's real source capture and materialisation, applied to an
// inert, fictional platform package: a scope no registry publishes, synthetic
// bytes pinned by the test itself, never executed, under owner-private scratch.
const NAME = "@fixture-agent-browser/cli-darwin-arm64";
const UNINSTALLED = "@fixture-agent-browser/cli-linux-x64-gnu";
const APP_VERSION = "0.0.0-fixture";
const host = { platform: "darwin", arch: "arm64" } as const;
const BYTES = Buffer.from("#!/bin/sh\n# Fictional agent-browser stand-in. Never executed.\nexit 97\n");
const OTHER = Buffer.from("#!/bin/sh\n# Fictional agent-browser stand-in. Never executed.\nexit 98\n");
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const pin: BundledAgentBrowserPin = { target: "darwin-arm64", platform: "darwin", arch: "arm64", packageName: NAME,
  version: BUNDLED_AGENT_BROWSER_VERSION, size: BYTES.length, sha256: sha(BYTES) };
const slotOf = (version: string) => `${NAME.replace("/", "+")}@${version}`;
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

let root: string;
beforeEach(() => { root = trustedTestScratch("managed-agent-browser-"); });
afterEach(async () => { await rm(root, { force: true, recursive: true }); });

const locate = (appRoot: string, signal?: AbortSignal) =>
  locateBundledAgentBrowser({ appRoot, host, pins: [pin], ...(signal === undefined ? {} : { signal }) });

/**
 * A pnpm workspace checkout of the app on a file system where pnpm hard-links
 * package files from its content-addressed store: the app declares the host's
 * copy and another platform's, and only the host's is installed, through the
 * app's own link to its `.pnpm` slot.
 */
async function pnpmCheckout(options: { readonly installed?: boolean; readonly bytes?: Buffer; readonly version?: string } = {}) {
  const workspace = join(root, "workspace");
  const app = join(workspace, "packages", "app");
  await mkdir(join(app, "dist"), { recursive: true, mode: 0o755 });
  await writeFile(join(workspace, "package.json"), json({ name: "fixture-workspace", private: true }), { mode: 0o644 });
  await writeFile(join(app, "package.json"), json({ name: "@mono-agent/app", version: APP_VERSION, type: "module",
    optionalDependencies: { [NAME]: BUNDLED_AGENT_BROWSER_VERSION, [UNINSTALLED]: BUNDLED_AGENT_BROWSER_VERSION } }), { mode: 0o644 });
  await writeFile(join(app, "dist", "cli.js"), "export {};\n", { mode: 0o644 });
  if (options.installed === false) return { workspace, app };
  const version = options.version ?? BUNDLED_AGENT_BROWSER_VERSION;
  const storeFile = join(root, "pnpm-store", "files", "ab", "fixture-exec");
  await mkdir(dirname(storeFile), { recursive: true, mode: 0o755 });
  await writeFile(storeFile, options.bytes ?? BYTES, { mode: 0o755 });
  await chmod(storeFile, 0o755);
  const real = join(workspace, "node_modules", ".pnpm", slotOf(version), "node_modules", ...NAME.split("/"));
  await mkdir(join(real, "bin"), { recursive: true, mode: 0o755 });
  await writeFile(join(real, "package.json"), json({ name: NAME, version, os: ["darwin"], cpu: ["arm64"],
    files: ["bin/agent-browser"], preferUnplugged: true }), { mode: 0o644 });
  const bin = join(real, "bin", "agent-browser");
  await link(storeFile, bin);
  const own = join(app, "node_modules", ...NAME.split("/"));
  await mkdir(dirname(own), { recursive: true, mode: 0o755 });
  await symlink(relative(dirname(own), real), own, "dir");
  return { workspace, app, real, bin };
}

/** The runtime's own copy of exactly the executing closure, as background services run it. */
async function stage(app: string) {
  const captured = await captureExecutionClosure(app, []);
  const stagingDir = join(root, "runtimes", "agent", APP_VERSION, "closure-fixture");
  await mkdir(stagingDir, { recursive: true, mode: 0o700 });
  await materializeExactExecutionClosure({ stagingDir, packageVersion: APP_VERSION, packageSource: app, nodePath: process.execPath,
    additionalPackages: [], expectedSourceClosureSha256: captured.sourceClosureSha256 });
  const lock = JSON.parse(await readFile(join(stagingDir, "package-lock.json"), "utf8")) as { packages: Record<string, unknown> };
  return { captured, stagingDir, app: join(stagingDir, "node_modules", "@mono-agent", "app"), lock };
}

/** An empty service PATH: the search completes and finds no agent-browser. */
async function emptyPath() {
  const dir = join(root, "service-bin");
  await mkdir(dir, { recursive: true, mode: 0o755 });
  return dir;
}

describe("the managed runtime's copy of the app's agent-browser", () => {
  it("stages a hard-linked pnpm copy as the runtime's own single-link executable, which selection accepts and rechecks", async () => {
    const source = await pnpmCheckout();
    expect((await lstat(source.bin!)).nlink).toBe(2);
    // The checkout's own copy is refused: a second hard link is never excepted.
    await expect(locate(source.app)).resolves.toEqual({ kind: "invalid", reason: "executable" });

    const staged = await stage(source.app);
    expect(staged.captured.nodes.map((node) => node.metadata.name)).toEqual(["@mono-agent/app", NAME]);
    const segment = `0001--fixture-agent-browser-cli-darwin-arm64-${BUNDLED_AGENT_BROWSER_VERSION}`;
    const store = join(staged.stagingDir, "node_modules", ".mono-agent-store", segment, "package");
    const own = join(staged.app, "node_modules", ...NAME.split("/"));
    expect(await readlink(own)).toBe(relative(dirname(own), store));
    const executable = join(await realpath(store), "bin", "agent-browser");
    const details = await lstat(executable);
    expect([details.isFile(), details.nlink, details.mode & 0o7777]).toEqual([true, 1, 0o755]);
    expect(await readFile(executable)).toEqual(BYTES);
    // Only the installed declaration is recorded; the other platform's stays out.
    expect(staged.lock.packages).toMatchObject({
      "node_modules/@mono-agent/app": { name: "@mono-agent/app", version: APP_VERSION, dependencies: { [NAME]: BUNDLED_AGENT_BROWSER_VERSION } },
      [`node_modules/.mono-agent-store/${segment}/package`]: { name: NAME, version: BUNDLED_AGENT_BROWSER_VERSION },
    });
    expect(JSON.stringify(staged.lock)).not.toContain(UNINSTALLED);

    const located = await locate(staged.app);
    expect(located).toMatchObject({ kind: "valid", layout: "managed", path: executable });

    // Selection for an omitted command with no agent-browser on the service
    // PATH: the staged copy, by absolute path, rechecked before each launch.
    const PATH = await emptyPath();
    const bundled = (signal?: AbortSignal) => locate(staged.app, signal);
    const fetchSelection = await webFetchBrowserCommand(undefined, { env: { PATH }, bundled });
    expect(fetchSelection).toMatchObject({ kind: "bundled", command: executable });
    const browser = await resolveBrowserCommand({ command: "agent-browser", commandSource: "default", workspace: root,
      hostEnv: { PATH }, bundled }, new AbortController().signal);
    expect(browser?.command).toBe(executable);
    if (fetchSelection.kind !== "bundled") throw new Error("expected the staged copy");
    await expect(fetchSelection.unchanged({ PATH })).resolves.toBe(true);
    await expect(browser!.unchanged!()).resolves.toBe(true);

    // A configured command never falls through to the staged copy.
    await expect(webFetchBrowserCommand("agent-browser", { env: { PATH }, bundled })).resolves.toEqual({ kind: "configured", command: "agent-browser" });
    await expect(resolveBrowserCommand({ command: "agent-browser", commandSource: "configured", workspace: root,
      hostEnv: { PATH }, bundled }, new AbortController().signal)).resolves.toBeUndefined();

    // Any change to the staged bytes ends the selection.
    await writeFile(executable, OTHER);
    await expect(fetchSelection.unchanged({ PATH })).resolves.toBe(false);
    await expect(browser!.unchanged!()).resolves.toBe(false);
    await expect(locate(staged.app)).resolves.toEqual({ kind: "invalid", reason: "executable" });
  });

  it("stages nothing for an omitted optional copy, which stays absent", async () => {
    const source = await pnpmCheckout({ installed: false });
    await expect(locate(source.app)).resolves.toEqual({ kind: "absent" });
    const staged = await stage(source.app);
    expect(staged.captured.nodes.map((node) => node.metadata.name)).toEqual(["@mono-agent/app"]);
    await expect(lstat(join(staged.app, "node_modules", ...NAME.split("/")))).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.stringify(staged.lock)).not.toContain("@fixture-agent-browser");
    await expect(locate(staged.app)).resolves.toEqual({ kind: "absent" });
    const PATH = await emptyPath();
    await expect(webFetchBrowserCommand(undefined, { env: { PATH }, bundled: (signal) => locate(staged.app, signal) }))
      .resolves.toMatchObject({ kind: "missing", command: "agent-browser", bundled: { kind: "absent" } });
  });

  it("keeps a copy with the wrong bytes refused after staging", async () => {
    const source = await pnpmCheckout({ bytes: OTHER });
    const staged = await stage(source.app);
    expect((await lstat(join(staged.app, "node_modules", ...NAME.split("/"), "bin", "agent-browser"))).nlink).toBe(1);
    await expect(locate(staged.app)).resolves.toEqual({ kind: "invalid", reason: "executable" });
    const PATH = await emptyPath();
    await expect(webFetchBrowserCommand(undefined, { env: { PATH }, bundled: (signal) => locate(staged.app, signal) }))
      .resolves.toMatchObject({ kind: "refused", bundled: { kind: "invalid", reason: "executable" } });
  });

  it("keeps a link to another version refused after staging", async () => {
    const source = await pnpmCheckout({ version: "0.44.0" });
    const staged = await stage(source.app);
    expect(staged.lock.packages).toMatchObject({
      "node_modules/@mono-agent/app": { dependencies: { [NAME]: "0.44.0" } },
    });
    await expect(locate(staged.app)).resolves.toEqual({ kind: "invalid", reason: "layout" });
  });
});
