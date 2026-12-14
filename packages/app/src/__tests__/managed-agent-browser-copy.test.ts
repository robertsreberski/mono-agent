import { createHash } from "node:crypto";
import { chmod, link, lstat, mkdir, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveBrowserCommand, webFetchBrowserCommand } from "../request-tools/browser-command.js";
import { locateBundledAgentBrowser } from "../request-tools/bundled-agent-browser.js";
import { BUNDLED_AGENT_BROWSER_PINS, BUNDLED_AGENT_BROWSER_VERSION, type BundledAgentBrowserPin } from "../service/managed-runtime/agent-browser-placement.js";
import { writeClosureManifest } from "../service/managed-runtime/installed-closure.js";
import { ensurePrivateRuntimeAncestors, runtimeLayout } from "../service/managed-runtime/layout.js";
import { PROVISIONAL_RUNTIME_INSTALLED_AT } from "../service/managed-runtime/marker.js";
import { findFastReusableRuntime, publishRuntimeReuseProof } from "../service/managed-runtime/reuse-proof.js";
import { AGENT_RUNTIME_NAMESPACE, MANAGED_RUNTIME_MARKER_PACKAGE } from "../service/managed-runtime/types.js";
import { captureExecutionClosure, materializeExactExecutionClosure } from "../service/managed-runtime/source-closure.js";
import { trustedTestScratch } from "./trusted-test-scratch.js";

// The managed runtime's real source capture and materialisation, applied to an
// inert, fictional platform package: real optional dependency names, synthetic
// bytes pinned by the test itself, never executed, under owner-private scratch.
const NAME = "@agent-browser/cli-darwin-arm64";
const UNINSTALLED = "@agent-browser/cli-linux-x64-gnu";
const APP_VERSION = "0.0.0-fixture";
const host = { platform: "darwin", arch: "arm64" } as const;
const BYTES = Buffer.from("inert fixture 01");
const OTHER = Buffer.from("inert fixture 02");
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
async function stage(app: string, stagingDir = join(root, "runtimes", "agent", APP_VERSION, "closure-fixture")) {
  const closure = await captureExecutionClosure(app, []);
  await mkdir(stagingDir, { recursive: true, mode: 0o700 });
  await materializeExactExecutionClosure({ stagingDir, packageVersion: APP_VERSION, packageSource: app, nodePath: process.execPath,
    additionalPackages: [], expectedSourceClosureSha256: closure.sourceClosureSha256 });
  const lock = JSON.parse(await readFile(join(stagingDir, "package-lock.json"), "utf8")) as { packages: Record<string, unknown> };
  const stagedApp = join(stagingDir, "node_modules", "@mono-agent", "app");
  expect((await captureExecutionClosure(stagedApp, [], stagingDir)).sourceClosureSha256).toBe(closure.sourceClosureSha256);
  return { captured: closure, stagingDir, app: stagedApp, lock };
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
    const segment = `0001--agent-browser-cli-darwin-arm64-${BUNDLED_AGENT_BROWSER_VERSION}`;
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
    expect(JSON.stringify(staged.lock)).not.toContain("@agent-browser");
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

  it.each(["slot", "manifest"])("keeps another version (%s) refused after staging", async (kind) => {
    const source = await pnpmCheckout(kind === "slot" ? { version: "0.44.0" } : {});
    if (kind === "manifest") {
      await writeFile(join(source.real!, "package.json"), json({ name: NAME, version: "0.44.0", os: [host.platform], cpu: [host.arch] }));
    }
    const staged = await stage(source.app);
    expect(staged.lock.packages).toMatchObject({
      "node_modules/@mono-agent/app": { dependencies: { [NAME]: "0.44.0" } },
    });
    await expect(locate(staged.app)).resolves.toEqual({ kind: "invalid", reason: "layout" });
  });
});

const APP = "@mono-agent/app";
const ownCopy = (app: string, name = NAME) => join(app, "node_modules", name);
const declarations = Object.fromEntries(BUNDLED_AGENT_BROWSER_PINS.map(({ packageName, version }) => [packageName, version]));
const owner = json({ name: "fictional-project", dependencies: { [APP]: APP_VERSION } });
const hidden = json({ lockfileVersion: 3, packages: {
  [`node_modules/${APP}`]: { version: APP_VERSION, optionalDependencies: declarations },
  [`node_modules/${NAME}`]: { version: pin.version, optional: true },
} });

async function installApp(project: string) {
  const app = join(project, "node_modules", APP);
  await mkdir(join(app, "dist"), { recursive: true });
  await writeFile(join(app, "package.json"), json({ name: APP, version: APP_VERSION, optionalDependencies: declarations }));
  await writeFile(join(app, "dist", "cli.js"), "export {};\n");
  return app;
}

async function installCopy(dir: string, packageName = NAME, transitive = false) {
  await mkdir(join(dir, "bin"), { recursive: true });
  await writeFile(join(dir, "bin", "agent-browser"), BYTES, { mode: 0o755 });
  await writeFile(join(dir, "package.json"), json({ name: packageName, version: pin.version, os: [host.platform], cpu: [host.arch],
    ...(transitive ? { dependencies: { "fixture-child": "1.0.0" } } : {}) }));
  if (transitive) {
    const child = ownCopy(dir, "fixture-child");
    await mkdir(child, { recursive: true });
    await writeFile(join(child, "package.json"), json({ name: "fixture-child", version: "1.0.0" }));
  }
}

async function expectOmitted(app: string) {
  const staged = await stage(app);
  expect(staged.captured.nodes.map((node) => node.metadata.name)).toEqual([APP]);
  expect(Object.keys(staged.lock.packages)).toEqual(["", `node_modules/${APP}`]);
  await expect(locate(staged.app)).resolves.toEqual({ kind: "absent" });
}

describe("the app's four optional platform edges", () => {
  it("ignores matching names above the workspace, including a foreign package's dependencies", async () => {
    const app = await installApp(join(root, "project"));
    for (const name of Object.keys(declarations)) await installCopy(ownCopy(root, name), name, name !== NAME);
    await expectOmitted(app);
  });

  it("leaves other optionals and transitive dependencies on ordinary resolution", async () => {
    const app = await installApp(join(root, "project"));
    const addon = "@fixture/addon";
    await writeFile(join(app, "package.json"), json({ name: APP, version: APP_VERSION,
      optionalDependencies: { ...declarations, [addon]: "1.0.0" } }));
    await mkdir(ownCopy(root, addon), { recursive: true });
    await writeFile(join(ownCopy(root, addon), "package.json"), json({ name: addon, version: "1.0.0",
      dependencies: { [NAME]: pin.version } }));
    await installCopy(ownCopy(root));
    const staged = await stage(app);
    expect(staged.captured.nodes.map((node) => node.metadata.name)).toEqual([APP, addon, NAME]);
    expect(staged.captured.nodes[0]?.dependencies.has(NAME)).toBe(false);
    await expect(locate(staged.app)).resolves.toEqual({ kind: "absent" });
  });

  it.each([{}, { dependencies: { [APP]: APP_VERSION, [NAME]: pin.version } }])(
    "does not adopt an independently installed sibling (%j)", async (manifest) => {
      const app = await installApp(root);
      await writeFile(join(root, "package.json"), json(manifest));
      await installCopy(ownCopy(root));
      await expectOmitted(app);
    });

  it.each(["off-store", "foreign-store", "dangling", "scope-link", "unsafe", "transitive", "linked-manifest"])(
    "does not traverse a bad own entry (%s) or fall through to a proved sibling", async (kind) => {
      const app = await installApp(root);
      await writeFile(join(root, "package.json"), owner);
      await installCopy(ownCopy(root));
      const entry = ownCopy(app);
      await mkdir(dirname(entry), { recursive: true });
      if (kind === "scope-link") {
        await rm(dirname(entry), { recursive: true });
        await symlink(dirname(ownCopy(root)), dirname(entry));
      } else if (kind === "unsafe" || kind === "transitive" || kind === "linked-manifest") {
        await installCopy(entry, NAME, kind === "transitive");
        if (kind === "unsafe") await chmod(entry, 0o777);
        if (kind === "linked-manifest") {
          await rm(join(entry, "package.json"));
          await symlink(join(ownCopy(root), "package.json"), join(entry, "package.json"));
        }
      } else {
        const foreign = kind === "foreign-store"
          ? ownCopy(join(root, "other", "node_modules", ".pnpm", slotOf(pin.version))) : join(root, "other");
        if (kind !== "dangling") await installCopy(foreign);
        await symlink(foreign, entry);
      }
      await expectOmitted(app);
    });

  it("keeps pnpm app-slot and platform metadata hardlinks only as sources", async () => {
    const store = join(root, "node_modules", ".pnpm");
    const project = join(store, `@mono-agent+app@${APP_VERSION}`);
    const app = await installApp(project);
    const copy = ownCopy(join(store, slotOf(pin.version)));
    await installCopy(copy);
    await mkdir(dirname(ownCopy(project)), { recursive: true });
    await symlink(copy, ownCopy(project));
    await link(join(app, "package.json"), join(root, "app-source"));
    await link(join(copy, "package.json"), join(root, "platform-source"));
    await link(join(copy, "bin", "agent-browser"), join(root, "binary-source"));
    await expect(locate(app)).resolves.toMatchObject({ kind: "invalid" });
    const staged = await stage(app);
    for (const file of [join(staged.app, "package.json"), join(ownCopy(staged.app), "package.json"),
      join(ownCopy(staged.app), "bin", "agent-browser")]) expect((await lstat(file)).nlink).toBe(1);
    await expect(locate(staged.app)).resolves.toMatchObject({ kind: "valid", layout: "managed" });
    await writeFile(join(staged.stagingDir, "package-lock.json"), "{}");
    expect((await captureExecutionClosure(staged.app, [])).nodes).toHaveLength(1);
  });

  it("uses npm's own nested package before its sibling", async () => {
    const app = await installApp(root);
    await writeFile(join(root, "package.json"), owner);
    await installCopy(ownCopy(root));
    await installCopy(ownCopy(app));
    const staged = await stage(app);
    expect(staged.captured.nodes[1]?.sourceRoot).toBe(ownCopy(app));
    await expect(locate(staged.app)).resolves.toMatchObject({ kind: "valid", layout: "managed" });
  });
});

/** Publish a real v5 proof and exercise the pre-capture search. No locks, processes or services. */
async function warmSearch(app: string) {
  const source = await captureExecutionClosure(app, []);
  const identity = { packageVersion: APP_VERSION, nodeAbi: "123", ...host,
    cliSha256: sha(await readFile(join(app, "dist", "cli.js"))), sourceClosureSha256: source.sourceClosureSha256 };
  const layout = runtimeLayout(root, identity, "fixture", 0);
  await ensurePrivateRuntimeAncestors(root, layout.versionAbiDir);
  const staged = await stage(app, layout.installRoot);
  const closureManifestSha256 = await writeClosureManifest(layout);
  const installed = await captureExecutionClosure(staged.app, [], layout.installRoot);
  await publishRuntimeReuseProof(layout, identity, app, [], staged.captured.reuseProof, {
    ...identity, packageName: MANAGED_RUNTIME_MARKER_PACKAGE, schema: "mono-agent.managed-runtime.v4",
    installedAt: PROVISIONAL_RUNTIME_INSTALLED_AT, executionProofSha256: installed.filesystemProofSha256, closureManifestSha256,
  }, { now: () => 1_000, sleep: async () => {}, randomId: () => "fixture", installPackage: materializeExactExecutionClosure });
  const search = () => findFastReusableRuntime({ ...identity, home: root, versionAbiDir: layout.versionAbiDir, packageSource: app,
    additionalPackages: [], namespace: AGENT_RUNTIME_NAMESPACE });
  await expect(search()).resolves.toMatchObject({ identity });
  return search;
}

describe("managed agent-browser pre-capture warm reuse", () => {
  it.each(["owner", "owner sibling", "hidden", "new lock", "shadow"])("does not reuse past %s drift", async (kind) => {
    const app = await installApp(root);
    await installCopy(ownCopy(root));
    await writeFile(join(root, "package.json"), owner);
    const lock = join(root, "node_modules", ".package-lock.json");
    if (kind === "hidden") await writeFile(lock, hidden);
    await mkdir(dirname(ownCopy(app)), { recursive: true });
    const search = await warmSearch(app);
    if (kind === "owner") await writeFile(join(root, "package.json"), "{}");
    else if (kind === "owner sibling") {
      await writeFile(join(root, "package.json"), json({ dependencies: { [APP]: APP_VERSION, [NAME]: pin.version } }));
      await expect(locate(app)).resolves.toEqual({ kind: "unsupported", reason: "layout" });
    } else if (kind === "shadow") await symlink(join(root, "missing"), ownCopy(app));
    else await writeFile(lock, "{}");
    await expect(search()).resolves.toBeUndefined();
    await expectOmitted(app);
  });

  it.each(["nested", "owner", "hidden"])("detects an omitted copy becoming installed via %s", async (kind) => {
    const app = await installApp(root);
    // Leave the app directory's own stats intact when the package appears.
    await mkdir(dirname(ownCopy(app)), { recursive: true });
    if (kind !== "nested") await installCopy(ownCopy(root));
    const search = await warmSearch(app);
    if (kind === "owner") await writeFile(join(root, "package.json"), owner);
    else if (kind === "hidden") await writeFile(join(root, "node_modules", ".package-lock.json"), hidden);
    else await installCopy(ownCopy(app));
    await expect(search()).resolves.toBeUndefined();
    const staged = await stage(app);
    await expect(locate(staged.app)).resolves.toMatchObject({ kind: "valid", layout: "managed" });
  });
});
