import { createHash } from "node:crypto";
import { chmod, link, mkdir, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { BrowserCliSession, type BrowserCliOptions } from "../request-tools/browser-cli.js";
import {
  browserCommandSelection, DEFAULT_BROWSER_COMMAND, resolveBrowserCommand, searchServicePath, webFetchBrowserCommand, webFetchBrowserCommandResolver,
} from "../request-tools/browser-command.js";
import { createBrowserReadiness } from "../request-tools/browser-readiness.js";
import { locateBundledAgentBrowser, type BundledAgentBrowser } from "../request-tools/bundled-agent-browser.js";
import { BUNDLED_AGENT_BROWSER_VERSION, type BundledAgentBrowserPin } from "../service/managed-runtime/agent-browser-placement.js";
import { createSharedBrowserRuntimeExtension } from "../request-tools/shared-browser.js";
import { configRuntimeFlags } from "../composition/configured-runtime-options.js";
import { resolveJsonMonoAgentConfig } from "@mono-agent/config";
import { accepted, browserRequest, scope } from "./browser-dispatch-fixture.js";
import { trustedTestScratch } from "./trusted-test-scratch.js";

// Selection only. Nothing here starts a process or a browser session: session
// creation is refused outright, and version checks are observed, not run.
// Every executable is an inert synthetic file under owner-private scratch.
const NAME = "@agent-browser/cli-darwin-arm64";
const BYTES = Buffer.from("#!/bin/sh\n# Fictional agent-browser stand-in. Never executed.\nexit 97\n");
const OTHER = Buffer.from("#!/bin/sh\n# Fictional agent-browser stand-in. Never executed.\nexit 98\n");
const pin: BundledAgentBrowserPin = { target: "darwin-arm64", platform: "darwin", arch: "arm64", packageName: NAME,
  version: BUNDLED_AGENT_BROWSER_VERSION, size: BYTES.length, sha256: createHash("sha256").update(BYTES).digest("hex") };
const signal = new AbortController().signal;
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

let root: string;
let emptyBin: string;
let globalBin: string;
let create: MockInstance<typeof BrowserCliSession.create>;
beforeEach(async () => {
  root = trustedTestScratch("browser-selection-");
  emptyBin = join(root, "empty-bin");
  globalBin = join(root, "global-bin");
  await mkdir(emptyBin, { mode: 0o755 });
  await mkdir(globalBin, { mode: 0o755 });
  create = vi.spyOn(BrowserCliSession, "create").mockRejectedValue(new Error("No browser session in selection tests."));
});
afterEach(async () => {
  expect(create).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  await rm(root, { force: true, recursive: true });
});

/** A synthetic npm global install of the app with its declared, nested copy. */
async function installedApp() {
  const app = join(root, "npm-global", "lib", "node_modules", "@mono-agent", "app");
  const cli = join(app, "node_modules", "@agent-browser", "cli-darwin-arm64");
  await mkdir(join(cli, "bin"), { recursive: true, mode: 0o755 });
  await writeFile(join(app, "package.json"), json({ name: "@mono-agent/app", version: "0.0.0-fixture", optionalDependencies: { [NAME]: BUNDLED_AGENT_BROWSER_VERSION } }), { mode: 0o644 });
  await writeFile(join(cli, "package.json"), json({ name: NAME, version: BUNDLED_AGENT_BROWSER_VERSION, os: ["darwin"], cpu: ["arm64"] }), { mode: 0o644 });
  const bin = join(cli, "bin", "agent-browser");
  await writeFile(bin, BYTES, { mode: 0o755 });
  await chmod(bin, 0o755);
  const located = vi.fn((abort?: AbortSignal) => locateBundledAgentBrowser({ appRoot: app, host: { platform: "darwin", arch: "arm64" }, pins: [pin], ...(abort === undefined ? {} : { signal: abort }) }));
  return { app, bin, located };
}
async function writeGlobal(mode = 0o755) {
  const path = join(globalBin, "agent-browser");
  await writeFile(path, BYTES, { mode });
  await chmod(path, mode);
  return path;
}
const stub = (result: BundledAgentBrowser) => vi.fn(async () => result);
const defaults = (extra: Partial<BrowserCliOptions> = {}): BrowserCliOptions => ({
  ...browserCommandSelection(undefined), workspace: root, hostEnv: { PATH: [emptyBin, globalBin].join(delimiter) }, ...extra,
});

describe("command provenance", () => {
  it("keeps an omitted command distinct from any configured one, including agent-browser", () => {
    expect(DEFAULT_BROWSER_COMMAND).toBe("agent-browser");
    expect(browserCommandSelection(undefined)).toEqual({ command: "agent-browser", commandSource: "default" });
    expect(browserCommandSelection("agent-browser")).toEqual({ command: "agent-browser", commandSource: "configured" });
    expect(browserCommandSelection("/opt/example/bin/agent-browser")).toEqual({ command: "/opt/example/bin/agent-browser", commandSource: "configured" });
  });
});

describe("one authoritative selection", () => {
  it("uses the first service PATH entry when present and never looks for the bundled copy", async () => {
    const global = await writeGlobal();
    const bundled = vi.fn();
    const selected = await resolveBrowserCommand(defaults({ bundled }), signal);
    expect(selected?.command).toBe(global);
    expect(bundled).not.toHaveBeenCalled();
    expect(await selected!.unchanged!()).toBe(true);
  });

  it("fails closed on an unsafe, dangling or invalid first PATH entry, without the bundled copy", async () => {
    const { located } = await installedApp();
    const global = join(globalBin, "agent-browser");
    for (const prepare of [
      async () => { await writeGlobal(0o644); },
      async () => { await writeGlobal(0o775); },
      async () => { await symlink(join(root, "missing-browser"), global); },
      async () => { await writeGlobal(); await link(global, join(root, "twin")); },
    ]) {
      await prepare();
      await expect(resolveBrowserCommand(defaults({ bundled: located }), signal)).rejects.toThrow();
      await rm(global, { force: true });
      await rm(join(root, "twin"), { force: true });
    }
    for (const PATH of ["", "relative-bin", `${emptyBin}:`, `${root}/x/../empty-bin`, Array(129).fill(emptyBin).join(delimiter)]) {
      await expect(resolveBrowserCommand(defaults({ bundled: located, hostEnv: { PATH } }), signal)).rejects.toThrow();
    }
    expect(located).not.toHaveBeenCalled();
  });

  it("uses the bundled copy by absolute path only after a complete PATH search finds nothing", async () => {
    const { bin, located } = await installedApp();
    const selected = await resolveBrowserCommand(defaults({ bundled: located }), signal);
    expect(selected?.command).toBe(realpathSync(bin));
    expect(selected?.commandSource).toBe("default");
    // The PATH handed to the process is never altered.
    expect(selected?.hostEnv).toEqual({ PATH: [emptyBin, globalBin].join(delimiter) });
    expect(located).toHaveBeenCalledTimes(1);
    expect(await selected!.unchanged!()).toBe(true);
  });

  it("treats an unset PATH as an incomplete search, not absence", async () => {
    const { located } = await installedApp();
    expect(await resolveBrowserCommand(defaults({ bundled: located, hostEnv: {} }), signal)).toBeUndefined();
    expect(located).not.toHaveBeenCalled();
  });

  it("never falls through from a configured name or path", async () => {
    const { located } = await installedApp();
    for (const command of ["agent-browser", join(root, "missing", "agent-browser")]) {
      expect(await resolveBrowserCommand({ ...defaults({ bundled: located }), ...browserCommandSelection(command) }, signal)).toBeUndefined();
    }
    // A caller that does not say where the command came from is strict.
    expect(await resolveBrowserCommand({ command: "agent-browser", workspace: root, hostEnv: { PATH: emptyBin }, bundled: located }, signal)).toBeUndefined();
    expect(located).not.toHaveBeenCalled();
    // A default that is not the default name is refused outright.
    await expect(resolveBrowserCommand(defaults({ command: "/opt/example/agent-browser", bundled: located }), signal)).rejects.toThrow();
  });

  it.each([
    ["not declared exactly by this app", { kind: "invalid", reason: "declaration" }, "failed"],
    ["not installed", { kind: "absent" }, "missing"],
    ["not available for this platform", { kind: "unsupported", reason: "platform" }, "missing"],
    ["not provably this app's", { kind: "unsupported", reason: "layout" }, "failed"],
    ["refused", { kind: "invalid", reason: "executable" }, "failed"],
  ] as const)("reports a bundled copy that is %s as %s", async (_name, result, expected) => {
    const bundled = stub(result);
    const resolution = resolveBrowserCommand(defaults({ bundled }), signal);
    if (expected === "missing") expect(await resolution).toBeUndefined();
    else await expect(resolution).rejects.toThrow();
    expect(bundled).toHaveBeenCalledTimes(1);
  });

  it("propagates cancellation before choosing the bundled copy", async () => {
    const { located } = await installedApp();
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    await expect(resolveBrowserCommand(defaults({ bundled: located }), controller.signal)).rejects.toThrow("cancelled");
    expect(located).not.toHaveBeenCalled();
  });
});

describe("rechecked before every launch", () => {
  it("refuses the pinned bundled binding once a PATH entry shadows it, and selects that entry next", async () => {
    const { bin, located } = await installedApp();
    const bundled = await resolveBrowserCommand(defaults({ bundled: located }), signal);
    expect(bundled?.command).toBe(realpathSync(bin));
    const global = await writeGlobal();
    expect(await bundled!.unchanged!()).toBe(false);
    const next = await resolveBrowserCommand(defaults({ bundled: located }), signal);
    expect(next?.command).toBe(global);
    // And back: once the PATH entry is gone, that binding is refused and the bundled copy returns.
    await unlink(global);
    expect(await next!.unchanged!()).toBe(false);
    expect((await resolveBrowserCommand(defaults({ bundled: located }), signal))?.command).toBe(realpathSync(bin));
  });

  it("refuses the bundled binding when its bytes, metadata or package change", async () => {
    const { app, bin, located } = await installedApp();
    let selected = await resolveBrowserCommand(defaults({ bundled: located }), signal);
    await utimes(bin, new Date(2030, 0, 2), new Date(2030, 0, 2));
    expect(await selected!.unchanged!()).toBe(false);
    selected = await resolveBrowserCommand(defaults({ bundled: located }), signal);
    await writeFile(bin, OTHER);
    expect(await selected!.unchanged!()).toBe(false);
    await expect(resolveBrowserCommand(defaults({ bundled: located }), signal)).rejects.toThrow();
    await writeFile(bin, BYTES);
    selected = await resolveBrowserCommand(defaults({ bundled: located }), signal);
    await writeFile(join(app, "package.json"), json({ name: "@mono-agent/app", version: "0.0.0-fixture" }));
    // The declaration is gone: the next launch is refused, and so is the copy.
    expect(await selected!.unchanged!()).toBe(false);
    await expect(resolveBrowserCommand(defaults({ bundled: located }), signal)).rejects.toThrow();
  });

  it("never replaces a PATH entry that turned unsafe with the bundled copy", async () => {
    const { located } = await installedApp();
    const global = await writeGlobal();
    const selected = await resolveBrowserCommand(defaults({ bundled: located }), signal);
    await chmod(global, 0o775);
    expect(await selected!.unchanged!()).toBe(false);
    await expect(resolveBrowserCommand(defaults({ bundled: located }), signal)).rejects.toThrow();
    expect(located).not.toHaveBeenCalled();
  });
});

describe("Check agent readiness", () => {
  const readiness = (options: BrowserCliOptions) => createBrowserReadiness({
    ...options, sourceId: "example", policy: { allowedTools: ["*"] }, acquire: async () => ({ releaseAfterSettlement() {} }),
  }).check(signal);

  it("checks the version of exactly the selected bundled copy, rechecked before the probe", async () => {
    const { bin, located } = await installedApp();
    const probed: string[] = [];
    vi.spyOn(BrowserCliSession, "checkVersion").mockImplementation(async (cli) => {
      probed.push(cli.command);
      return await cli.unchanged?.() ? { state: "compatible", version: BUNDLED_AGENT_BROWSER_VERSION } : { state: "failed" };
    });
    expect((await readiness(defaults({ bundled: located }))).cli).toEqual({ state: "compatible", version: BUNDLED_AGENT_BROWSER_VERSION });
    expect(probed).toEqual([realpathSync(bin)]);
  });

  it.each([
    ["an absent bundled copy", () => stub({ kind: "absent" }), {}, { state: "missing" }],
    ["a copy this app does not declare exactly", () => stub({ kind: "invalid", reason: "declaration" }), {}, { state: "failed" }],
    ["an unsupported platform", () => stub({ kind: "unsupported", reason: "platform" }), {}, { state: "missing" }],
    ["an unproven layout", () => stub({ kind: "unsupported", reason: "layout" }), {}, { state: "failed" }],
    ["an invalid bundled copy", () => stub({ kind: "invalid", reason: "changed" }), {}, { state: "failed" }],
    ["an unset service PATH", () => stub({ kind: "absent" }), { hostEnv: {} }, { state: "missing" }],
    ["a configured agent-browser", () => stub({ kind: "absent" }), browserCommandSelection("agent-browser"), { state: "missing" }],
  ] as const)("reports %s without a probe and without a path", async (_name, bundled, extra, cli) => {
    const probe = vi.spyOn(BrowserCliSession, "checkVersion");
    const report = await readiness({ ...defaults({ bundled: bundled() }), ...extra });
    expect(report.cli).toEqual(cli);
    expect(JSON.stringify(report)).not.toContain(root);
    expect(probe).not.toHaveBeenCalled();
  });
});

describe("shared and isolated Browser binding", () => {
  const unavailable = () => vi.fn(async () => ({ status: "unavailable" as const, reason: "fixture" }));

  it("carries an omitted command into the default selection for shared and isolated turns", async () => {
    const { bin, located } = await installedApp();
    const probed: string[] = [];
    vi.spyOn(BrowserCliSession, "checkVersion").mockImplementation(async (cli) => {
      probed.push(cli.command);
      expect(cli.commandSource).toBe("default");
      expect(await cli.unchanged?.()).toBe(true);
      // Shared turns continue to the console grant; isolated ones stop here, before any tool server starts.
      return probed.length === 1 ? { state: "compatible", version: BUNDLED_AGENT_BROWSER_VERSION } : { state: "failed" };
    });
    const createClient = unavailable();
    for (const mode of ["shared", "isolated"] as const) {
      const extension = createSharedBrowserRuntimeExtension({ sourceId: scope.sourceId, policy: { allowedTools: ["*"], disallowedTools: [] },
        workspace: root, createClient, browserCli: { hostEnv: { PATH: emptyBin }, bundled: located } });
      const input = browserRequest(mode);
      await expect(accepted(input, () => extension(input), mode)).rejects.toMatchObject({ code: "browser_binding_failed" });
    }
    expect(probed).toEqual([realpathSync(bin), realpathSync(bin)]);
    // The shared turn got as far as asking the console for its grant, after the version check.
    expect(createClient).toHaveBeenCalledTimes(1);
  });

  it("keeps a configured agent-browser exclusive, so a missing one fails binding without the bundled copy", async () => {
    const { located } = await installedApp();
    const probe = vi.spyOn(BrowserCliSession, "checkVersion");
    const createClient = unavailable();
    for (const mode of ["shared", "isolated"] as const) {
      const extension = createSharedBrowserRuntimeExtension({ sourceId: scope.sourceId, policy: { allowedTools: ["*"], disallowedTools: [] },
        workspace: root, createClient, browserCommand: "agent-browser", browserCli: { hostEnv: { PATH: emptyBin }, bundled: located } });
      const input = browserRequest(mode);
      await expect(accepted(input, () => extension(input), mode)).rejects.toMatchObject({ code: "browser_binding_failed" });
    }
    expect(located).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    expect(createClient).not.toHaveBeenCalled();
  });
});

describe("the shared PATH search and WebFetch's selection", () => {
  it("distinguishes a present entry, a complete empty search, an unset PATH and one that cannot be searched", async () => {
    const global = await writeGlobal();
    expect(await searchServicePath("agent-browser", [emptyBin, globalBin].join(delimiter))).toBe(global);
    expect(await searchServicePath("agent-browser", emptyBin)).toBeNull();
    expect(await searchServicePath("agent-browser", undefined)).toBeUndefined();
    for (const PATH of ["", "relative-bin", `${emptyBin}:`, `${root}/x/../empty-bin`, Array(129).fill(emptyBin).join(delimiter)]) {
      await expect(searchServicePath("agent-browser", PATH)).rejects.toThrow();
    }
  });

  it("keeps WebFetch's command unless nothing is configured and the complete PATH search is empty", async () => {
    const { bin, located } = await installedApp();
    expect(await webFetchBrowserCommand("agent-browser", { env: { PATH: emptyBin }, bundled: located })).toEqual({ kind: "configured", command: "agent-browser" });
    expect(await webFetchBrowserCommand(undefined, { env: {}, bundled: located })).toEqual({ kind: "path", command: "agent-browser", search: "unset" });
    expect(await webFetchBrowserCommand(undefined, { env: { PATH: "relative-bin" }, bundled: located })).toEqual({ kind: "path", command: "agent-browser", search: "invalid" });
    expect(located).not.toHaveBeenCalled();
    const selected = await webFetchBrowserCommand(undefined, { env: { PATH: [emptyBin, globalBin].join(delimiter) }, bundled: located });
    if (selected.kind !== "bundled") throw new Error(`Expected the bundled copy, got ${selected.kind}`);
    expect(selected.command).toBe(realpathSync(bin));
    const env = { PATH: [emptyBin, globalBin].join(delimiter) };
    expect(await selected.unchanged(env)).toBe(true);
    // Rechecked against the PATH each launch is given, not the one it was selected with.
    expect(await selected.unchanged({ PATH: emptyBin })).toBe(true);
    expect(await selected.unchanged({})).toBe(false);
    expect(await selected.unchanged({ PATH: "relative-bin" })).toBe(false);
    // A global that appears afterwards shadows it: the selection no longer holds, and the next one is by name.
    await writeGlobal(0o644);
    expect(await selected.unchanged(env)).toBe(false);
    expect(await selected.unchanged({ PATH: emptyBin })).toBe(true);
    expect(await webFetchBrowserCommand(undefined, { env: { PATH: [emptyBin, globalBin].join(delimiter) }, bundled: located }))
      .toEqual({ kind: "path", command: "agent-browser", search: "present" });
    for (const [result, kind] of [[{ kind: "absent" }, "missing"], [{ kind: "invalid", reason: "metadata" }, "refused"], [{ kind: "unsupported", reason: "layout" }, "refused"]] as const) {
      expect(await webFetchBrowserCommand(undefined, { env: { PATH: emptyBin }, bundled: stub(result) })).toMatchObject({ kind });
    }
  });
});

describe("WebFetch's host resolver", () => {
  it("is part of the runtime options only for an omitted command with rendering on", () => {
    const flags = (fetch: Record<string, string> | undefined) => configRuntimeFlags(resolveJsonMonoAgentConfig({ cwd: root, json: {
      runtime: { model: "openai-codex:gpt-6.1-terra" }, context: { identityPath: "IDENTITY.md" }, ...(fetch === undefined ? {} : { tools: { web: { fetch } } }) } }));
    expect(flags({ render: "auto" }).webBrowserCommandResolver).toBeTypeOf("function");
    for (const fetch of [undefined, { render: "never" }, { render: "auto", browserCommand: "agent-browser" }, { render: "auto", browserCommand: "/opt/example/bin/agent-browser" }]) {
      expect(flags(fetch)).not.toHaveProperty("webBrowserCommandResolver");
    }
  });

  it("exists only for an omitted command with rendering on, outside Windows", () => {
    expect(webFetchBrowserCommandResolver(undefined)).toBeUndefined();
    expect(webFetchBrowserCommandResolver({ render: "never" })).toBeUndefined();
    expect(webFetchBrowserCommandResolver({ render: "auto", browserCommand: "agent-browser" })).toBeUndefined();
    expect(webFetchBrowserCommandResolver({ render: "auto", browserCommand: "/opt/example/bin/agent-browser" })).toBeUndefined();
    expect(webFetchBrowserCommandResolver({ render: "auto" }, { platform: "win32" })).toBeUndefined();
    expect(webFetchBrowserCommandResolver({ render: "auto" })).toBeTypeOf("function");
  });

  it("launches by name as before unless the complete PATH search is empty, and pins the copy against each launch's PATH", async () => {
    const { bin, located } = await installedApp();
    const resolve = webFetchBrowserCommandResolver({ render: "auto" }, { bundled: located })!;
    const env = { PATH: [emptyBin, globalBin].join(delimiter), HOME: root };
    const pinned = await resolve({ env, signal });
    expect(pinned.command).toBe(realpathSync(bin));
    expect(await pinned.unchanged!(env)).toBe(true);
    const global = await writeGlobal();
    // Mid-render, the launch PATH now has an entry: refused, never relaunched by name.
    expect(await pinned.unchanged!(env)).toBe(false);
    expect(await pinned.unchanged!({ ...env, PATH: emptyBin })).toBe(true);
    // A by-name selection is the legacy launch: no copy, no recheck.
    expect(await resolve({ env })).toEqual({ command: "agent-browser" });
    await unlink(global);
    for (const PATH of [undefined, "relative-bin"]) expect(await resolve({ env: { PATH } })).toEqual({ command: "agent-browser" });
    expect(await webFetchBrowserCommandResolver({ render: "auto" }, { bundled: stub({ kind: "absent" }) })!({ env })).toEqual({ command: "agent-browser" });
  });

  it("refuses a refused copy without naming it", async () => {
    for (const result of [{ kind: "invalid", reason: "executable" }, { kind: "unsupported", reason: "layout" }] as const) {
      const failure = await webFetchBrowserCommandResolver({ render: "auto" }, { bundled: stub(result) })!({ env: { PATH: emptyBin } }).then(() => undefined, (error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(String((failure as Error).message)).not.toContain(root);
    }
  });
});
