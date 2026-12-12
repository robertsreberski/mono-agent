import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SandboxPolicy } from "@mono-agent/turn/host/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BROWSER_INPUT_SCHEMA, browserCommands, browserSummary, validateBrowserInput } from "../request-tools/browser-actions.js";
import { parseBatch } from "../request-tools/browser-cli.js";
import { createBrowserTool, type SharedChromeAccess } from "../request-tools/browser-tool.js";

/**
 * A stand-in agent-browser executable: answers `batch` from stdin like the
 * real CLI (checked against agent-browser 0.33.1), keeps page state in its
 * private socket directory, and logs argv and environment for assertions.
 */
const FAKE = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const dir = process.env.AGENT_BROWSER_SOCKET_DIR;
const args = process.argv.slice(2);
const session = args[args.indexOf("--session") + 1];
fs.appendFileSync(path.join(path.dirname(process.argv[1]), "calls.log"), JSON.stringify({ args, env: Object.keys(process.env).sort(), cdp: process.env.AGENT_BROWSER_CDP ?? null }) + "\n");
const stateFile = path.join(dir, session + ".state.json");
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { url: "about:blank", title: "", typed: {} };
fs.writeFileSync(path.join(dir, session + ".sock"), "");
if (args.includes("close")) { fs.rmSync(path.join(dir, session + ".sock"), { force: true }); console.log(JSON.stringify({ success: true, data: { closed: true }, error: null })); process.exit(0); }
let input = "";
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  const steps = [];
  for (const command of JSON.parse(input)) {
    const [name, ...rest] = command;
    let result = null, error = null;
    if (name === "open") { state.url = rest[0]; state.title = rest[0].includes("checkout") ? "Checkout" : "Example Shop"; result = { url: state.url, title: state.title }; }
    else if (name === "snapshot") result = { refs: { e1: { role: "textbox", name: "Email" }, e2: { role: "button", name: "Continue" }, e3: { role: "textbox", name: "Password" }, e4: { role: "combobox", name: "Delivery" } }, snapshot: "- textbox \"Email\" [ref=e1]" };
    else if (name === "get" && rest[0] === "url") result = { url: state.url };
    else if (name === "get" && rest[0] === "title") result = { title: state.title };
    else if (name === "get" && rest[0] === "attr") result = { value: rest[1] === "@e3" && rest[2] === "type" ? "password" : "" };
    else if (name === "fill" || name === "type") { state.typed[rest[0]] = rest[1]; result = { filled: rest[0] }; }
    else if (name === "click" && rest[0] === "@e2") { state.url = state.url + "#delivery"; result = { clicked: rest[0] }; }
    else if (name === "click" && rest[0] === "@e1") { error = "Element is not visible: " + (state.typed["@e1"] ?? ""); }
    else if (name === "select") result = { selected: rest.slice(1) };
    else if (name === "screenshot") { fs.writeFileSync(rest[0], Buffer.from([0x89, 0x50, 0x4e, 0x47])); result = { path: rest[0] }; }
    else if (name === "tab") result = { tabs: [{ tabId: "t1", title: state.title, url: state.url, active: true }] };
    else result = { ok: true };
    steps.push({ command, success: error === null, result: error === null ? result : null, error });
    if (error !== null && args.includes("--bail")) break;
  }
  fs.writeFileSync(stateFile, JSON.stringify(state));
  console.log(JSON.stringify(steps));
});
`;

let root: string;
let command: string;
let log: string;
let cleanups: Array<() => Promise<void>> = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "browser-tool-"));
  command = join(root, "agent-browser");
  log = join(root, "calls.log");
  await writeFile(command, FAKE);
  await chmod(command, 0o755);
});
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
  await rm(root, { recursive: true, force: true });
});

const calls = async (): Promise<Array<{ args: string[]; env: string[]; cdp: string | null }>> =>
  existsSync(log) ? (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { args: string[]; env: string[]; cdp: string | null }) : [];

function sharedAccess(overrides: Partial<{ connected: boolean; userDriving: boolean; activeTarget: string }> = {}): SharedChromeAccess & { describe: ReturnType<typeof vi.fn>; connected: boolean; userDriving: boolean; activeTarget: string } {
  const state = { connected: true, userDriving: false, activeTarget: "T1", ...overrides };
  return Object.assign(state, {
    endpoint: `ws://127.0.0.1:4100/internal/v1/browser/${"A".repeat(43)}/cdp`,
    describe: vi.fn(async () => ({
      connected: state.connected, platform: "mac",
      tabs: [
        { targetId: "T1", title: "Checkout", url: "https://shop.example/checkout?token=secret", userDriving: state.userDriving, active: state.activeTarget === "T1", origin: "agent" },
        { targetId: "T2", title: "Inbox", url: "https://mail.example/", userDriving: false, active: state.activeTarget === "T2", origin: "user" },
      ],
    })),
  });
}

function tool(shared?: SharedChromeAccess, extra: { sandboxPolicy?: SandboxPolicy; turn?: AbortController } = {}) {
  const created = createBrowserTool({
    shared, unavailableReason: "extension_not_connected", turnSignal: (extra.turn ?? new AbortController()).signal,
    cli: {
      command, workspace: root,
      hostEnv: { PATH: process.env.PATH, HOME: root, AGENT_BROWSER_PROFILE: "/should/not/leak", HTTPS_PROXY: "http://proxy" },
      ...(extra.sandboxPolicy === undefined ? {} : { sandboxPolicy: extra.sandboxPolicy }),
      // The real sandbox seam with no policy runs the command as is.
    },
  });
  cleanups.push(created.close);
  return created;
}

describe("Browser actions", () => {
  it("validates each action's fields strictly and never builds free selectors or eval", () => {
    expect(() => BROWSER_INPUT_SCHEMA.parse({ action: "eval", text: "document.cookie" })).toThrow();
    expect(() => BROWSER_INPUT_SCHEMA.parse({ action: "click", selector: "#buy" })).toThrow();
    expect(() => validateBrowserInput({ action: "click", ref: "#buy" })).toThrow(/ref/u);
    expect(() => validateBrowserInput({ action: "click", ref: "@e1", url: "https://x.example/" })).toThrow(/does not take url/u);
    expect(() => validateBrowserInput({ action: "open", url: "javascript:alert(1)" })).toThrow(/http/u);
    expect(() => validateBrowserInput({ action: "open", url: "https://user:pass@shop.example/" })).toThrow(/credentials/u);
    expect(() => validateBrowserInput({ action: "press", key: "--cdp" })).toThrow(/key/u);
    expect(() => validateBrowserInput({ action: "wait", text: "a", ms: 5 })).toThrow(/exactly one/u);
    expect(() => validateBrowserInput({ action: "tab_select", tab: "--session" })).toThrow(/tab/u);
    // Flag-looking text is only ever a value inside the JSON command.
    expect(browserCommands({ action: "fill", ref: "@e1", text: "--cdp ws://elsewhere" })).toEqual([["fill", "@e1", "--cdp ws://elsewhere"]]);
  });

  it("summarises outcomes from roles, names and titles, never from typed values", () => {
    const email = { role: "textbox", name: "Email" };
    expect(browserSummary({ action: "fill", ref: "@e1", text: "morgan@example.com" }, { element: email })).toBe("Filled “Email”");
    expect(browserSummary({ action: "select", ref: "@e4", values: ["Express"] }, { element: { role: "combobox", name: "Delivery" } })).toBe("Selected an option in “Delivery”");
    expect(browserSummary({ action: "click", ref: "@e9" }, { element: { role: "button", name: "\u202eevil\u0007 name" } })).toBe("Clicked “evil name”");
    expect(browserSummary({ action: "open", url: "https://shop.example/a?b" }, { host: "shop.example" })).toBe("Opened shop.example");
    expect(browserSummary({ action: "press", key: "x" }, {})).toBe("Pressed a key");
  });

  it("parses agent-browser batch answers and refusals", () => {
    expect(parseBatch('[{"command":["get","url"],"success":true,"result":{"url":"u"},"error":null}]')).toEqual([{ ok: true, result: { url: "u" }, error: null }]);
    expect(() => parseBatch('{"success":false,"error":"Invalid JSON input"}')).toThrow(/Invalid JSON input/u);
  });
});

describe("Browser tool on shared Chrome", () => {
  it("acts through a private, fresh session with values on stdin only, and reports readable outcomes", async () => {
    const shared = sharedAccess();
    const browser = tool(shared);
    const opened = await browser.call({ action: "open", url: "https://shop.example/checkout" });
    expect(opened.structuredContent).toEqual({
      schema: 1, browser: "shared", action: "open", kind: "nav", ok: true, summary: "Opened “Checkout”", platform: "mac",
      tab: { targetId: "T1", title: "Checkout", host: "shop.example" }, tabCount: 2,
    });
    expect((await browser.call({ action: "snapshot" })).structuredContent).toMatchObject({ ok: true, summary: "Read the page", kind: "read" });
    const filled = await browser.call({ action: "fill", ref: "e1", text: "--session other" });
    expect(filled.structuredContent).toMatchObject({ ok: true, summary: "Filled “Email”" });
    expect(JSON.stringify(filled)).not.toContain("--session other");
    const clicked = await browser.call({ action: "click", ref: "@e2" });
    expect(clicked.structuredContent.summary).toBe("Clicked “Continue”");

    const log = await calls();
    const sessionArg = (entry: { args: string[] }) => entry.args[entry.args.indexOf("--session") + 1];
    expect(new Set(log.map(sessionArg)).size).toBe(1);
    expect(sessionArg(log[0]!)).toMatch(/^s[0-9a-f]{12}$/u);
    for (const entry of log) {
      // Fixed host arguments; nothing the model wrote.
      expect(entry.args.filter((arg) => !arg.startsWith("/")).join(" ")).toMatch(/^--json --config --content-boundaries --max-output 60000 --session s[0-9a-f]{12} batch --bail$/u);
      expect(entry.cdp).toBe(shared.endpoint);
      expect(entry.env).not.toContain("AGENT_BROWSER_PROFILE");
      expect(entry.env).not.toContain("HTTPS_PROXY");
      expect(entry.env).toContain("AGENT_BROWSER_SOCKET_DIR");
    }
  });

  it("refuses stale refs, a changed tab, a user who is driving and secret fields, without running the action", async () => {
    const shared = sharedAccess();
    const browser = tool(shared);
    await browser.call({ action: "open", url: "https://shop.example/checkout" });
    expect((await browser.call({ action: "click", ref: "@e2" })).structuredContent.error).toEqual({ code: "stale_ref" });
    await browser.call({ action: "snapshot" });
    expect((await browser.call({ action: "fill", ref: "@e3", text: "hunter22" })).structuredContent.error).toEqual({ code: "password_field_requires_user" });
    shared.userDriving = true;
    expect((await browser.call({ action: "press", key: "Enter" })).structuredContent.error).toEqual({ code: "user_driving" });
    expect((await browser.call({ action: "select", ref: "@e4", values: ["Express"] })).structuredContent.error).toEqual({ code: "user_driving" });
    shared.userDriving = false;
    // The page moved on: refs from before are stale.
    await browser.call({ action: "click", ref: "@e2" });
    expect((await browser.call({ action: "click", ref: "@e2" })).structuredContent.error).toEqual({ code: "stale_ref" });
    await browser.call({ action: "snapshot" });
    shared.activeTarget = "T2";
    expect((await browser.call({ action: "click", ref: "@e2" })).structuredContent.error).toEqual({ code: "target_changed" });
    // Nothing was typed into the password field.
    const entry = (await calls()).at(-1)!;
    const dir = entry.args[entry.args.indexOf("--config") + 1]!.replace(/\/config\.json$/u, "");
    const session = entry.args[entry.args.indexOf("--session") + 1]!;
    const state = JSON.parse(await readFile(join(dir, `${session}.state.json`), "utf8")) as { typed: Record<string, string> };
    expect(state.typed).not.toHaveProperty("@e3");
  });

  it("redacts typed text from errors, classifies disconnects and revocation, and closes its daemon at the end", async () => {
    const shared = sharedAccess();
    const turn = new AbortController();
    const browser = tool(shared, { turn });
    await browser.call({ action: "open", url: "https://shop.example/checkout" });
    await browser.call({ action: "snapshot" });
    await browser.call({ action: "fill", ref: "@e1", text: "morgan-private" });
    const failed = await browser.call({ action: "click", ref: "@e1" });
    expect(failed.isError).toBe(true);
    expect(JSON.stringify(failed)).not.toContain("morgan-private");
    expect(JSON.stringify(failed)).toContain("[typed text]");
    shared.connected = false;
    expect((await browser.call({ action: "reload" })).structuredContent.error).toEqual({ code: "shared_chrome_disconnected" });
    shared.describe.mockRejectedValueOnce(Object.assign(new Error("revoked"), { code: "shared_browser_revoked" }));
    expect((await browser.call({ action: "back" })).structuredContent.error).toEqual({ code: "shared_browser_revoked" });
    const dirs = new Set((await calls()).map((entry) => entry.args[entry.args.indexOf("--config") + 1]!.replace(/\/config\.json$/u, "")));
    expect(dirs.size).toBe(1);
    const [dir] = [...dirs];
    expect(existsSync(dir!)).toBe(true);
    await browser.close();
    expect((await calls()).at(-1)!.args).toContain("close");
    expect(existsSync(dir!)).toBe(false);
    turn.abort();
    expect((await browser.call({ action: "tabs" })).structuredContent.error).toEqual({ code: "shared_browser_revoked" });
  });
});

describe("Browser tool, isolated", () => {
  it("is never the silent default, runs without the user's Chrome, and honours the sandbox network policy", async () => {
    const unavailable = tool(undefined);
    expect((await unavailable.call({ action: "open", url: "https://shop.example/" })).structuredContent).toMatchObject({ browser: "shared", ok: false, error: { code: "shared_chrome_unavailable" } });
    const isolated = await unavailable.call({ action: "open", url: "https://shop.example/", browser: "isolated" });
    expect(isolated.structuredContent).toMatchObject({ browser: "isolated", ok: true, summary: "Opened “Example Shop”", tab: { title: "Example Shop", host: "shop.example" } });
    const entry = (await calls()).at(-1)!;
    expect(entry.cdp).toBeNull();
    expect(entry.args[entry.args.indexOf("--session") + 1]).toMatch(/^i[0-9a-f]{12}$/u);
    const shot = await unavailable.call({ action: "screenshot", browser: "isolated" });
    expect(shot.content.some((part) => part.type === "image")).toBe(true);

    const none = { mode: "workspace-write", tempRoot: root, network: { mode: "none", allowlist: [] } } as unknown as SandboxPolicy;
    expect((await tool(undefined, { sandboxPolicy: none }).call({ action: "open", url: "https://shop.example/", browser: "isolated" })).structuredContent.error)
      .toEqual({ code: "isolated_blocked_by_policy" });
    const allowlist = { mode: "workspace-write", tempRoot: root, network: { mode: "allowlist", allowlist: ["docs.example"] } } as unknown as SandboxPolicy;
    expect((await tool(undefined, { sandboxPolicy: allowlist }).call({ action: "open", url: "https://shop.example/", browser: "isolated" })).structuredContent.error)
      .toEqual({ code: "sandbox_blocks_url" });
  });

  it("reports a missing agent-browser plainly", async () => {
    const missing = createBrowserTool({ shared: undefined, turnSignal: new AbortController().signal, cli: { command: join(root, "absent"), workspace: root } });
    cleanups.push(missing.close);
    expect((await missing.call({ action: "open", url: "https://shop.example/", browser: "isolated" })).structuredContent.error).toEqual({ code: "browser_command_missing" });
  });
});
