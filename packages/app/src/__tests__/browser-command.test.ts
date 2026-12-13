import { chmod, link, mkdir, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveBrowserCommand } from "../request-tools/browser-command.js";
import { npmBrowserSecondLink } from "../setup/browser-executable-layout.js";
import { BrowserCliSession } from "../request-tools/browser-cli.js";
import { createBrowserReadiness } from "../request-tools/browser-readiness.js";
import { settingsPathTrust } from "../setup/settings-path-trust.js";
import { nativeBrowserTarget, npmBrowserLayout, type NpmBrowserLayout } from "./npm-agent-browser-fixture.js";
import { trustedTestScratch } from "./trusted-test-scratch.js";

const signal = new AbortController().signal;
let root: string;
let fallback: string;
let marker: string;

beforeEach(async () => {
  root = trustedTestScratch("browser-command-");
  // A valid single-link install later on PATH: it must never be used instead
  // of a refused first match.
  fallback = join(root, "fallback");
  marker = join(root, "fallback-launched");
  await mkdir(fallback, { mode: 0o755 });
  await writeFile(join(fallback, "agent-browser"), `#!/bin/sh\necho launched >> '${marker}'\necho 'agent-browser 0.33.1'\n`, { mode: 0o755 });
});
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { force: true, recursive: true }); });

const check = (env: { PATH?: string }, command = "agent-browser") => createBrowserReadiness({
  sourceId: "example", command, workspace: root, policy: { allowedTools: ["*"] }, hostEnv: env,
  acquire: async () => ({ releaseAfterSettlement() {} }),
}).check(signal);

describe("npm native layout mapping", () => {
  const prefix = "/opt/example/lib/node_modules/agent-browser";
  it.each([
    ["darwin", "arm64", "agent-browser-darwin-arm64", "cli-darwin-arm64"],
    ["darwin", "x64", "agent-browser-darwin-x64", "cli-darwin-x64"],
    ["linux", "x64", "agent-browser-linux-x64", "cli-linux-x64-gnu"],
    ["linux", "arm64", "agent-browser-linux-musl-arm64", "cli-linux-arm64-musl"],
  ])("accounts for the nested %s %s platform package only", (platform, arch, binary, pkg) => {
    expect(npmBrowserSecondLink(`${prefix}/bin/${binary}`, platform, arch))
      .toBe(`${prefix}/node_modules/@agent-browser/${pkg}/bin/agent-browser`);
  });
  it.each([
    [`${prefix}/bin/agent-browser-darwin-arm64`, "darwin", "x64"],
    [`${prefix}/bin/agent-browser-linux-x64`, "darwin", "x64"],
    [`${prefix}/bin/agent-browser-darwin-musl-arm64`, "darwin", "arm64"],
    [`${prefix}/bin/agent-browser-win32-x64.exe`, "win32", "x64"],
    [`${prefix}/node_modules/@agent-browser/cli-darwin-arm64/bin/agent-browser`, "darwin", "arm64"],
    ["/opt/example/lib/node_modules/agent-browser-fork/bin/agent-browser-darwin-arm64", "darwin", "arm64"],
    ["/opt/example/agent-browser/bin/agent-browser-darwin-arm64", "darwin", "arm64"],
    [`${prefix}/bin/agent-browser`, "darwin", "arm64"],
  ])("expects no second link for %s on %s %s", (canonical, platform, arch) => {
    expect(npmBrowserSecondLink(canonical, platform, arch)).toBeUndefined();
  });
});

describe("Settings and runtime agree on browser command spelling", () => {
  const firstPresent = (raw: string, path: string | undefined) =>
    settingsPathTrust().firstPresentLinkedExecutable(raw, path, (canonical) => npmBrowserSecondLink(canonical));
  const resolves = async (command: string, PATH: string) =>
    (await resolveBrowserCommand({ command, workspace: root, hostEnv: { PATH } }, signal).then((cli) => cli?.command, () => "refused"));

  it("refuses parent segments that a symlinked parent would resolve elsewhere", async () => {
    // `alias/..` names `sub` to the OS but normalizes to `root`.
    await mkdir(join(root, "sub", "child"), { recursive: true, mode: 0o755 });
    await symlink(join(root, "sub", "child"), join(root, "alias"));
    await writeFile(join(root, "agent-browser"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const aliased = `${root}/alias/..`;
    for (const [raw, PATH] of [[`${aliased}/agent-browser`, fallback], ["agent-browser", aliased],
      ["agent-browser", `${root}/fallback/../fallback`]] as const) {
      await expect(firstPresent(raw, PATH)).rejects.toThrow();
      expect(await resolves(raw, PATH)).toBe("refused");
    }
    // Settings keeps vetting the whole PATH up front; runtime stops at the
    // first present entry and would refuse the parent segment if it got there.
    await expect(firstPresent("agent-browser", `${fallback}:${aliased}`)).rejects.toThrow();
    expect(await resolves("agent-browser", `${fallback}:${aliased}`)).toBe(join(fallback, "agent-browser"));
    expect(await resolves("agent-browser", `${join(root, "empty")}:${aliased}`)).toBe("refused");
    // The same commands without parent segments remain valid in both.
    expect(await firstPresent(join(root, "agent-browser"), aliased)).toContain(join(root, "agent-browser"));
    expect(await resolves(join(root, "agent-browser"), aliased)).toBe(join(root, "agent-browser"));
    expect(await firstPresent("agent-browser", root)).toContain(join(root, "agent-browser"));
  });

  it("caps the service PATH at 128 entries even when the first one matches", async () => {
    const PATH = (count: number) => Array.from({ length: count }, () => fallback).join(":");
    expect(await firstPresent("agent-browser", PATH(128))).toContain(join(fallback, "agent-browser"));
    expect(await resolves("agent-browser", PATH(128))).toBe(join(fallback, "agent-browser"));
    await expect(firstPresent("agent-browser", PATH(129))).rejects.toThrow();
    expect(await resolves("agent-browser", PATH(129))).toBe("refused");
    // An absolute command does not consult PATH at all.
    expect(await firstPresent(join(fallback, "agent-browser"), PATH(129))).toContain(join(fallback, "agent-browser"));
    expect(await resolves(join(fallback, "agent-browser"), PATH(129))).toBe(join(fallback, "agent-browser"));
    expect(existsSync(marker)).toBe(false);
  });
});

describe.skipIf(nativeBrowserTarget() === undefined)("global npm agent-browser on the service PATH", () => {
  let layout: NpmBrowserLayout;
  beforeEach(async () => { layout = await npmBrowserLayout(root); });

  it("passes the version-only probe with the default name, without configuration", async () => {
    const PATH = `${layout.bin}:${fallback}`;
    const cli = await resolveBrowserCommand({ command: "agent-browser", workspace: root, hostEnv: { PATH } }, signal);
    expect(cli?.command).toBe(layout.entry);
    expect(await cli?.unchanged?.()).toBe(true);
    expect((await check({ PATH })).cli).toEqual({ state: "compatible", version: "0.45.0" });
    // An explicit path to the bin entry or its canonical target selects it too.
    for (const command of [layout.entry, layout.native]) {
      expect((await check({ PATH: fallback }, command)).cli).toEqual({ state: "compatible", version: "0.45.0" });
    }
    expect(existsSync(marker)).toBe(false);
  });

  it("keeps generic Settings trust and the reverse direction strict", async () => {
    const trust = settingsPathTrust();
    await expect(trust.attest(layout.native, "executable")).rejects.toThrow();
    await expect(trust.attest(layout.platformCopy, "file")).rejects.toThrow();
    await expect(trust.candidates([{ path: layout.entry, directory: layout.bin }])).rejects.toThrow();
    await expect(trust.firstPresentLinkedExecutable("agent-browser", layout.bin, () => undefined)).rejects.toThrow();
    expect(await trust.firstPresentLinkedExecutable("agent-browser", layout.bin, (path) => npmBrowserSecondLink(path))).toContain(layout.native);
    await expect(trust.attestLinkedExecutable(layout.platformCopy, (path) => npmBrowserSecondLink(path))).rejects.toThrow();
    // Proof needs the caller's exact expected entry, not any second link.
    await expect(trust.attestLinkedExecutable(layout.native, () => join(root, "elsewhere"))).rejects.toThrow();
    expect((await check({ PATH: fallback }, layout.platformCopy)).cli.state).toBe("failed");
  });

  const twinDir = () => join(layout.packageRoot, "node_modules", "@agent-browser", nativeBrowserTarget()!.packageName, "bin");
  it.each<[string, () => Promise<void>]>([
    ["a third, unaccounted link", async () => { await link(layout.native, join(root, "extra")); }],
    ["the second link outside the platform package", async () => {
      await unlink(layout.platformCopy);
      await link(layout.native, join(root, "elsewhere"));
    }],
    ["a symlink in place of the platform copy", async () => {
      await unlink(layout.platformCopy);
      await link(layout.native, join(root, "elsewhere"));
      await symlink(layout.native, layout.platformCopy);
    }],
    ["a different file in place of the platform copy", async () => {
      await unlink(layout.platformCopy);
      await link(layout.native, join(root, "elsewhere"));
      await writeFile(layout.platformCopy, "#!/bin/sh\necho 'agent-browser 0.45.0'\n", { mode: 0o755 });
    }],
    ["a symlinked alias for the nested node_modules", async () => {
      await rename(join(layout.packageRoot, "node_modules"), join(root, "aliased"));
      await symlink(join(root, "aliased"), join(layout.packageRoot, "node_modules"));
    }],
    ["an untrusted platform package directory", async () => { await chmod(twinDir(), 0o777); }],
    ["a writable native binary", async () => { await chmod(layout.native, 0o777); }],
    ["a dangling bin entry", async () => {
      await unlink(layout.entry);
      await symlink("../lib/node_modules/agent-browser/bin/missing", layout.entry);
    }],
  ])("fails closed on %s instead of trying a later install", async (_name, mutate) => {
    await mutate();
    expect((await check({ PATH: `${layout.bin}:${fallback}` })).cli.state).toBe("failed");
    expect(existsSync(marker)).toBe(false);
  });

  it("re-attests the pair at launch and refuses a changed link set", async () => {
    const calls = join(root, "calls");
    layout = await npmBrowserLayout(join(root, "launch"), `echo "$@" >> '${calls}'\necho '[{"success":true,"result":{}}]'`);
    const options = { command: "agent-browser", workspace: root, hostEnv: { PATH: `${layout.bin}:${fallback}` } };
    const cli = (await resolveBrowserCommand(options, signal))!;
    const session = await BrowserCliSession.create("isolated", cli);
    try {
      expect(await session.run([["tabs"]], { timeoutMs: 5_000 })).toEqual([{ ok: true, ran: true, result: {}, error: null }]);
      expect(await readFile(calls, "utf8")).toMatch(/ batch --bail\n$/u);
      // Replacing the twin with an independent copy leaves a single-link file
      // a fresh check may accept, but not the binding this turn attested.
      await unlink(layout.platformCopy);
      await writeFile(layout.platformCopy, await readFile(layout.native), { mode: 0o755 });
      expect(await cli.unchanged?.()).toBe(false);
      await expect(session.run([["tabs"]], { timeoutMs: 5_000 })).rejects.toThrow(/command changed/u);
      expect((await readFile(calls, "utf8")).split("\n").filter(Boolean)).toHaveLength(1);
    } finally { await session.close(); }
    const fresh = (await resolveBrowserCommand(options, signal))!;
    await link(layout.native, join(root, "extra"));
    expect(await fresh.unchanged?.()).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  it("never substitutes another install for an explicit command", async () => {
    const PATH = `${layout.bin}:${fallback}`;
    expect((await check({ PATH }, join(root, "absent", "agent-browser"))).cli.state).toBe("missing");
    expect((await check({ PATH }, "browser-cli")).cli.state).toBe("missing");
    await link(layout.native, join(root, "extra"));
    expect((await check({ PATH }, layout.entry)).cli.state).toBe("failed");
    expect((await check({ PATH }, layout.native)).cli.state).toBe("failed");
    expect(existsSync(marker)).toBe(false);
  });

  it("reads the current service PATH for every new check", async () => {
    const env = { PATH: fallback };
    const readiness = createBrowserReadiness({ sourceId: "example", command: "agent-browser", workspace: root,
      policy: { allowedTools: ["*"] }, hostEnv: env, acquire: async () => ({ releaseAfterSettlement() {} }) });
    const now = vi.spyOn(performance, "now");
    expect((await readiness.check(signal)).cli).toEqual({ state: "compatible", version: "0.33.1" });
    env.PATH = `${layout.bin}:${fallback}`;
    now.mockReturnValue(performance.now() + 2_000);
    expect((await readiness.check(signal)).cli).toEqual({ state: "compatible", version: "0.45.0" });
  });
});
