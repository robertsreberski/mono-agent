import { createHash } from "node:crypto";
import { chmod, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveJsonMonoAgentConfig } from "@mono-agent/config";
import { webToolsSection } from "../doctor/web-tools.js";
import type { DoctorStatusExecFile, ValidateMonoAgentFolderOptions } from "../doctor/options.js";
import { locateBundledAgentBrowser, type BundledAgentBrowser } from "../request-tools/bundled-agent-browser.js";
import { BUNDLED_AGENT_BROWSER_VERSION, type BundledAgentBrowserPin } from "../service/managed-runtime/agent-browser-placement.js";
import { trustedTestScratch } from "./trusted-test-scratch.js";

// doctor's WebFetch renderer check, section only. Every version check goes to
// a recording stand-in, so nothing is ever run; the copy installed with Mono
// Agent is an inert synthetic file located through the real locator.
const NAME = "@agent-browser/cli-darwin-arm64";
const BYTES = Buffer.from("#!/bin/sh\n# Fictional agent-browser stand-in. Never executed.\nexit 97\n");
const pin: BundledAgentBrowserPin = { target: "darwin-arm64", platform: "darwin", arch: "arm64", packageName: NAME,
  version: BUNDLED_AGENT_BROWSER_VERSION, size: BYTES.length, sha256: createHash("sha256").update(BYTES).digest("hex") };
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

let root: string;
let emptyBin: string;
let globalBin: string;
beforeEach(async () => {
  root = trustedTestScratch("doctor-browser-command-");
  emptyBin = join(root, "empty-bin");
  globalBin = join(root, "global-bin");
  await mkdir(emptyBin, { mode: 0o755 });
  await mkdir(globalBin, { mode: 0o755 });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { force: true, recursive: true });
});

async function installedApp() {
  const app = join(root, "npm-global", "lib", "node_modules", "@mono-agent", "app");
  const cli = join(app, "node_modules", "@agent-browser", "cli-darwin-arm64");
  await mkdir(join(cli, "bin"), { recursive: true, mode: 0o755 });
  await writeFile(join(app, "package.json"), json({ name: "@mono-agent/app", version: "0.0.0-fixture", optionalDependencies: { [NAME]: BUNDLED_AGENT_BROWSER_VERSION } }), { mode: 0o644 });
  await writeFile(join(cli, "package.json"), json({ name: NAME, version: BUNDLED_AGENT_BROWSER_VERSION, os: ["darwin"], cpu: ["arm64"] }), { mode: 0o644 });
  const bin = join(cli, "bin", "agent-browser");
  await writeFile(bin, BYTES, { mode: 0o755 });
  await chmod(bin, 0o755);
  const located = vi.fn((signal?: AbortSignal) => locateBundledAgentBrowser({ appRoot: app, host: { platform: "darwin", arch: "arm64" }, pins: [pin],
    ...(signal === undefined ? {} : { signal }) }));
  return { app, bin, located };
}

/** Records every version check and answers with `stdout`, or fails as a missing command would. */
function versions(stdout?: string) {
  const run = vi.fn<DoctorStatusExecFile>(async () => {
    if (stdout === undefined) throw Object.assign(new Error("spawn agent-browser ENOENT"), { code: "ENOENT" });
    return { stdout };
  });
  return run;
}

async function check(fetch: Record<string, unknown>, input: Partial<ValidateMonoAgentFolderOptions> & Pick<ValidateMonoAgentFolderOptions, "statusExecFile">, liveness = true) {
  const config = resolveJsonMonoAgentConfig({ cwd: root, json: { runtime: { model: "openai-codex:gpt-6.1-terra" }, context: { identityPath: "IDENTITY.md" },
    tools: { web: { search: { backend: "local" }, fetch: { provider: "local", render: "auto", ...fetch } } } } });
  const section = await webToolsSection(config, { cwd: root, configPath: join(root, "mono-agent.config.json"), env: { PATH: emptyBin }, ...input }, liveness);
  const at = section.details.indexOf("WebFetch browser rendering: auto.");
  expect(at).toBeGreaterThanOrEqual(0);
  return { status: section.status, browser: section.details.slice(at + 1) };
}
const stub = (result: BundledAgentBrowser) => vi.fn(async () => result);

describe("doctor's agent-browser check follows WebFetch's selection", () => {
  it("looks nothing up and runs nothing unless liveness was requested", async () => {
    const { located } = await installedApp();
    const run = versions("agent-browser 0.45.0\n");
    for (const [fetch, label] of [[{}, "agent-browser"], [{ browserCommand: "/opt/example/bin/agent-browser" }, "/opt/example/bin/agent-browser"]] as const) {
      expect((await check(fetch, { statusExecFile: run, agentBrowserCopy: located }, false)).browser).toEqual([`agent-browser liveness was not probed (${label}).`]);
    }
    expect(located).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("probes the copy installed with Mono Agent by absolute path, only after a complete, empty PATH search and a full recheck", async () => {
    const { bin, located } = await installedApp();
    const run = versions(`agent-browser ${BUNDLED_AGENT_BROWSER_VERSION}\n`);
    const result = await check({}, { statusExecFile: run, agentBrowserCopy: located, env: { PATH: [emptyBin, globalBin].join(delimiter), LANG: "C" } });
    expect(result).toEqual({ status: "ok", browser: [`agent-browser v${BUNDLED_AGENT_BROWSER_VERSION} is ready (installed with Mono Agent).`] });
    // Located once, then the whole selection again just before the version check.
    expect(located).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledTimes(1);
    // That exact file, with the PATH it was given and nothing added to it.
    expect(run).toHaveBeenCalledWith(realpathSync(bin), ["--version"], expect.objectContaining({ cwd: root, env: { PATH: [emptyBin, globalBin].join(delimiter), LANG: "C" } }));
  });

  it("does not claim the copy is ready when it reports anything but the pinned version", async () => {
    const { located } = await installedApp();
    for (const [stdout, detail] of [
      ["agent-browser 0.46.0\n", `[WARN] The agent-browser copy installed with Mono Agent reported v0.46.0, not the pinned v${BUNDLED_AGENT_BROWSER_VERSION}; WebFetch auto rendering may fail.`],
      [undefined, "[WARN] The agent-browser copy installed with Mono Agent failed its version check; WebFetch auto rendering may fail."],
    ] as const) {
      expect(await check({}, { statusExecFile: versions(stdout), agentBrowserCopy: located })).toEqual({ status: "waiting", browser: [detail] });
    }
  });

  it("never runs a copy whose selection changed before its version check", async () => {
    const { located } = await installedApp();
    // A global appears on PATH between the selection and the version check.
    const appearing = vi.fn(async (signal?: AbortSignal) => {
      const result = await located(signal);
      if (appearing.mock.calls.length === 1) await writeFile(join(globalBin, "agent-browser"), BYTES, { mode: 0o755 });
      return result;
    });
    // Or the copy's own proof changes.
    let call = 0;
    const drifting = vi.fn(async (signal?: AbortSignal) => {
      const result = await located(signal);
      return result.kind === "valid" && ++call > 1 ? { ...result, evidence: `${result.evidence}:changed` } : result;
    });
    for (const agentBrowserCopy of [appearing, drifting]) {
      const run = versions(`agent-browser ${BUNDLED_AGENT_BROWSER_VERSION}\n`);
      expect(await check({}, { statusExecFile: run, agentBrowserCopy, env: { PATH: [emptyBin, globalBin].join(delimiter) } })).toEqual({ status: "waiting",
        browser: ["[WARN] The agent-browser copy installed with Mono Agent, or PATH, changed while it was being checked; it was not run. Run the check again."] });
      expect(run).not.toHaveBeenCalled();
      await rm(join(globalBin, "agent-browser"), { force: true });
    }
    expect(appearing).toHaveBeenCalledTimes(1);
    expect(drifting).toHaveBeenCalledTimes(2);
  });

  it("refuses a present but refused or unprovable copy without running anything", async () => {
    for (const [result, reason] of [
      [{ kind: "invalid", reason: "executable" }, "it failed verification (executable)"],
      // An app manifest without its exact pin is refused like any other proof, never "no copy".
      [{ kind: "invalid", reason: "declaration" }, "it failed verification (declaration)"],
      [{ kind: "unsupported", reason: "layout" }, "it is not provably this installation's own"],
    ] as const) {
      const run = versions("agent-browser 0.45.0\n");
      expect(await check({}, { statusExecFile: run, agentBrowserCopy: stub(result) })).toEqual({ status: "waiting", browser: [
        `[WARN] PATH has no agent-browser, and the copy installed with Mono Agent was refused: ${reason}. WebFetch auto rendering will fail without running it. `
        + "Reinstall Mono Agent, or install agent-browser on PATH or set tools.web.fetch.browserCommand."] });
      expect(run).not.toHaveBeenCalled();
    }
  });

  it.each([
    ["not installed", { kind: "absent" }, "PATH has no agent-browser, and the copy this Mono Agent declares is not installed (for example, optional dependencies were omitted). "
      + "Reinstall Mono Agent with optional dependencies, or install agent-browser on PATH or set tools.web.fetch.browserCommand."],
    ["unsupported here", { kind: "unsupported", reason: "platform" }, "PATH has no agent-browser, and Mono Agent includes no copy for this platform. Install agent-browser on PATH or set tools.web.fetch.browserCommand."],
  ] as const)("reports a missing renderer truthfully when the copy is %s, probing by name as WebFetch launches", async (_name, result, reason) => {
    const run = versions();
    const agentBrowserCopy = stub(result);
    expect(await check({}, { statusExecFile: run, agentBrowserCopy })).toEqual({ status: "waiting",
      browser: ["[WARN] agent-browser is missing or unreadable; WebFetch auto rendering requires >=0.33.1.", reason] });
    expect(run.mock.calls.map(([file]) => file)).toEqual(["agent-browser"]);
    expect(agentBrowserCopy).toHaveBeenCalledTimes(1);
  });
});

describe("configured and PATH commands keep their probe", () => {
  it("probes a configured name or path exactly, never the copy, and says how to recover from a pin", async () => {
    const { located } = await installedApp();
    for (const command of ["agent-browser", "/opt/example/bin/agent-browser"]) {
      const missing = versions();
      expect(await check({ browserCommand: command }, { statusExecFile: missing, agentBrowserCopy: located })).toEqual({ status: "waiting", browser: [
        "[WARN] agent-browser is missing or unreadable; WebFetch auto rendering requires >=0.33.1.",
        `tools.web.fetch.browserCommand is set, so WebFetch launches only ${JSON.stringify(command)} and never Mono Agent's own copy. `
        + "Install or correct it, or remove the setting to use agent-browser from PATH, otherwise a copy installed with Mono Agent where this install includes one."] });
      expect(missing.mock.calls.map(([file]) => file)).toEqual([command]);
      const old = versions("agent-browser 0.26.0\n");
      expect((await check({ browserCommand: command }, { statusExecFile: old, agentBrowserCopy: located })).browser)
        .toEqual(["[WARN] agent-browser is v0.26.0; WebFetch auto rendering requires >=0.33.1."]);
      expect((await check({ browserCommand: command }, { statusExecFile: versions("agent-browser 0.45.0\n"), agentBrowserCopy: located })))
        .toEqual({ status: "ok", browser: ["agent-browser v0.45.0 is ready."] });
    }
    expect(located).not.toHaveBeenCalled();
  });

  it("probes agent-browser by name whenever PATH has an entry, even an unsafe or dangling one, and never the copy", async () => {
    const { located } = await installedApp();
    const entry = join(globalBin, "agent-browser");
    const env = { PATH: [emptyBin, globalBin].join(delimiter) };
    for (const prepare of [
      () => writeFile(entry, BYTES, { mode: 0o755 }),
      async () => { await writeFile(entry, BYTES, { mode: 0o666 }); await chmod(entry, 0o666); },
      () => symlink(join(root, "missing-browser"), entry),
    ]) {
      await prepare();
      const ok = versions("agent-browser 0.33.1\n");
      expect(await check({}, { statusExecFile: ok, agentBrowserCopy: located, env })).toEqual({ status: "ok", browser: ["agent-browser v0.33.1 is ready."] });
      expect(ok.mock.calls.map(([file]) => file)).toEqual(["agent-browser"]);
      expect((await check({}, { statusExecFile: versions(), agentBrowserCopy: located, env })).browser).toEqual([
        "[WARN] agent-browser is missing or unreadable; WebFetch auto rendering requires >=0.33.1.",
        "WebFetch launches agent-browser by name from PATH; while PATH has an entry named agent-browser, Mono Agent does not use its own copy."]);
      await rm(entry, { force: true });
    }
    expect(located).not.toHaveBeenCalled();
  });

  it("never treats an unset or unsearchable PATH as empty, and keeps the by-name probe", async () => {
    const { located } = await installedApp();
    const incomplete = "PATH could not be searched completely (an empty, relative or parent-directory entry, more than 128 entries, or an entry that cannot be checked), "
      + "so Mono Agent did not look for its own agent-browser copy.";
    for (const [env, reason] of [
      [{}, "PATH is unset, so Mono Agent did not look for its own agent-browser copy."],
      [{ PATH: "" }, incomplete],
      [{ PATH: `${emptyBin}${delimiter}` }, incomplete],
      [{ PATH: "relative-bin" }, incomplete],
      [{ PATH: `${root}/global-bin/../empty-bin` }, incomplete],
      [{ PATH: Array(129).fill(emptyBin).join(delimiter) }, incomplete],
    ] as const) {
      const run = versions();
      expect((await check({}, { statusExecFile: run, agentBrowserCopy: located, env })).browser).toEqual([
        "[WARN] agent-browser is missing or unreadable; WebFetch auto rendering requires >=0.33.1.", reason]);
      expect(run.mock.calls.map(([file]) => file)).toEqual(["agent-browser"]);
    }
    expect(located).not.toHaveBeenCalled();
  });
});
