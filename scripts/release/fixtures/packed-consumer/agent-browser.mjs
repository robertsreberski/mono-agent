import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** Independently locate exactly one npm package, nested or hoisted, before comparing the app's selection. */
export function expectedPackedAgentBrowser(appDir, consumerDir, packageName) {
  const entries = [appDir, consumerDir].map((base) => join(base, "node_modules", ...packageName.split("/")))
    .filter((dir) => lstatSync(dir, { throwIfNoEntry: false }) !== undefined);
  assert.equal(entries.length, 1, `Expected exactly one installed ${packageName}`);
  assert.ok(lstatSync(entries[0]).isDirectory(), `Expected a real npm directory for ${packageName}`);
  return realpathSync(join(entries[0], "bin", "agent-browser"));
}

/**
 * The packed app's own selection of agent-browser for an omitted
 * `tools.web.fetch.browserCommand` and a service PATH without agent-browser,
 * through the installed package's code: Browser (`resolveBrowserCommand`) and
 * WebFetch (`webFetchBrowserCommand` and its resolver). Nothing is configured,
 * no shim or wrapper is involved, and only the selected, attested copy is
 * ever run, with `--version` only. A configured command, an entry on PATH or
 * an unset PATH never falls through to the copy.
 *
 * `installed`: this host's pinned copy (when the host has one) is selected by
 * absolute path and rechecked. `omitted`: the platform package alone is missing.
 */
export async function verifyPackedAgentBrowserSelection({ appDir, consumerDir, expect }) {
  if (expect !== "installed" && expect !== "omitted") throw new Error(`Unknown agent-browser expectation ${expect}.`);
  const load = (relative) => import(pathToFileURL(join(appDir, "dist", "request-tools", relative)).href);
  const commands = await load("browser-command.js");
  const bundled = await load("bundled-agent-browser.js");
  const scratch = mkdtempSync(join(tmpdir(), "mono-agent-packed-agent-browser-"));
  try {
    const serviceBin = join(scratch, "service-bin");
    mkdirSync(serviceBin, { mode: 0o755 });
    const env = { PATH: serviceBin };
    const signal = () => new AbortController().signal;
    const browser = (commandSource, hostEnv) => commands.resolveBrowserCommand({
      command: "agent-browser", commandSource, workspace: scratch, hostEnv,
    }, signal());
    assert.equal(await commands.searchServicePath("agent-browser", env.PATH), null);

    // Never a fallthrough: a configured command, any entry on PATH (even an
    // unusable one) and an unset PATH keep today's by-name behaviour.
    assert.deepEqual(await commands.webFetchBrowserCommand("agent-browser", { env }), { kind: "configured", command: "agent-browser" });
    assert.equal(commands.webFetchBrowserCommandResolver({ render: "auto", browserCommand: "agent-browser" }), undefined);
    assert.equal(await browser("configured", env), undefined);
    const shadowBin = join(scratch, "shadow-bin");
    mkdirSync(shadowBin, { mode: 0o755 });
    writeFileSync(join(shadowBin, "agent-browser"), "not an executable\n", { mode: 0o644 });
    chmodSync(join(shadowBin, "agent-browser"), 0o644);
    assert.deepEqual(await commands.webFetchBrowserCommand(undefined, { env: { PATH: shadowBin } }),
      { kind: "path", command: "agent-browser", search: "present" });
    await assert.rejects(browser("default", { PATH: shadowBin }));
    assert.deepEqual(await commands.webFetchBrowserCommand(undefined, { env: {} }), { kind: "path", command: "agent-browser", search: "unset" });

    const pin = bundled.bundledAgentBrowserPin();
    const located = await bundled.locateBundledAgentBrowser();
    const selection = await commands.webFetchBrowserCommand(undefined, { env });
    const resolver = commands.webFetchBrowserCommandResolver({ render: "auto" });
    if (expect === "omitted" || pin === undefined) {
      assert.deepEqual(located, pin === undefined ? { kind: "unsupported", reason: "platform" } : { kind: "absent" });
      assert.equal(selection.kind, "missing", JSON.stringify(selection));
      assert.equal(await browser("default", env), undefined);
      return { selected: undefined };
    }

    assert.equal(located.kind, "valid", JSON.stringify(located));
    const expected = expectedPackedAgentBrowser(appDir, consumerDir, pin.packageName);
    assert.equal(located.path, expected);
    assert.equal(located.layout, "npm");
    assert.equal(selection.kind, "bundled", JSON.stringify(selection));
    assert.equal(selection.command, expected);
    const selected = await browser("default", env);
    assert.equal(selected?.command, expected);
    assert.equal((await resolver({ env })).command, expected);
    assert.equal(await selected.unchanged(), true);
    assert.equal(await selection.unchanged(env), true);

    // `--version` only, on exactly the verified path, in an empty private
    // working directory and home, with the same PATH.
    const cwd = join(scratch, "cwd");
    const home = join(scratch, "home");
    mkdirSync(cwd, { mode: 0o700 });
    mkdirSync(home, { mode: 0o700 });
    const result = spawnSync(selection.command, ["--version"], {
      cwd, env: { PATH: serviceBin, HOME: home, TMPDIR: scratch, LANG: "C" }, encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, maxBuffer: 64 * 1024,
    });
    assert.equal(result.status, 0, JSON.stringify(result));
    assert.equal(result.stderr, "");
    assert.match(result.stdout, new RegExp(`^agent-browser v?${pin.version.replaceAll(".", "\\.")}\\r?\\n?$`, "u"));
    assert.deepEqual(readdirSync(cwd), []);
    assert.equal(await selection.unchanged(env), true);
    return { selected: expected };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
