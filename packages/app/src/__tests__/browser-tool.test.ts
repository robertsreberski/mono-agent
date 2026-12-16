import { accepted, browserRequest } from "./browser-dispatch-fixture.js";
import { trustedTestScratch } from "./trusted-test-scratch.js";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SandboxPolicy } from "@mono-agent/turn/host/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AGENT_BROWSER_INPUT_SCHEMA } from "../request-tools/agent-entry.js";
import { BROWSER_ACTIONS, BROWSER_INPUT_SCHEMA, browserCommands, browserStepInput, browserSummary, validateBrowserInput, type BrowserInput } from "../request-tools/browser-actions.js";
import { BROWSER_SCHEMAS } from "../request-tools/shared-browser.js";
import { parseBatch, type BrowserCliOptions } from "../request-tools/browser-cli.js";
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
if (args[0] === "--version") { console.log("agent-browser 0.33.1"); process.exit(0); }
const session = args[args.indexOf("--session") + 1];
const home = path.dirname(process.argv[1]);
const modeFile = path.join(home, "mode.json");
const mode = fs.existsSync(modeFile) ? JSON.parse(fs.readFileSync(modeFile, "utf8")) : {};
fs.appendFileSync(path.join(home, "calls.log"), JSON.stringify({ args, env: Object.keys(process.env).sort(), cdp: Boolean(process.env.AGENT_BROWSER_CDP) }) + "\n");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const stateFile = path.join(dir, session + ".state.json");
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { url: "about:blank", title: "", typed: {} };
fs.writeFileSync(path.join(dir, session + ".sock"), "");
if (args.includes("close")) { fs.rmSync(path.join(dir, session + ".sock"), { force: true }); console.log(JSON.stringify({ success: true, data: { closed: true }, error: null })); process.exit(0); }
let input = "";
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  if (mode.cdpFailure) {
    const endpoint = process.env.AGENT_BROWSER_CDP;
    const error = "Unable to connect: " + (mode.cdpFailure === "step" ? endpoint.split("/").at(-2) : endpoint);
    const failure = { success: false, error };
    console.log(JSON.stringify(mode.cdpFailure === "step" ? [failure] : failure));
    return;
  }
  const steps = [];
  fs.writeFileSync(path.join(home, "last-batch.json"), input);
  fs.appendFileSync(path.join(home, "batches.log"), input + "\n");
  for (const command of JSON.parse(input)) {
    const [name, ...rest] = command;
    let result = null, error = null;
    if (name === "open") { state.url = rest[0]; state.title = rest[0].includes("checkout") ? "Checkout" : "Example Shop"; result = { url: state.url, title: state.title }; }
    else if (name === "snapshot") result = { refs: { e1: { role: "textbox", name: "Email" }, e2: { role: "button", name: "Continue" }, e3: { role: "textbox", name: "Password" }, e4: { role: "combobox", name: "Delivery" } }, snapshot: "- textbox \"Email\" [ref=e1]" + (mode.bigSnapshot ? "\n- paragraph: a fictional product description".repeat(200) : "") };
    else if (name === "get" && rest[0] === "url") result = { url: state.url };
    else if (name === "get" && rest[0] === "title") result = { title: state.title };
    else if (name === "get" && rest[0] === "attr" && mode.attr === "fail") error = "Element not found";
    else if (name === "get" && rest[0] === "attr" && mode.attr === "garbled") result = { value: 7 };
    else if (name === "get" && rest[0] === "attr") result = { value: rest[1] === "@e3" && rest[2] === "type" ? "password" : null };
    else if (name === "fill" || name === "type") { state.typed[rest[0]] = rest[1]; result = { filled: rest[0] }; }
    else if (name === "click" && rest[0] === "@e2") { state.url = state.url + "#delivery"; state.title = "Results for " + String(state.typed["@e1"] ?? "").toUpperCase(); result = { clicked: rest[0] }; }
    else if (name === "click" && rest[0] === "@e1") { error = "Element is not visible: " + (state.typed["@e1"] ?? ""); }
    else if (name === "select") result = { selected: rest.slice(1) };
    else if (name === "screenshot") {
      const shot = rest[0];
      if (mode.screenshot === "large") fs.writeFileSync(shot, Buffer.concat([PNG, Buffer.alloc(6 * 1024 * 1024)]));
      else if (mode.screenshot === "invalid") fs.writeFileSync(shot, "not an image");
      else if (mode.screenshot === "symlink") fs.symlinkSync(mode.target, shot);
      else if (mode.screenshot === "hardlink") fs.linkSync(mode.target, shot);
      else if (mode.screenshot !== "missing") fs.writeFileSync(shot, mode.bigImage ? Buffer.concat([PNG, Buffer.alloc(8000)]) : PNG);
      result = { path: shot };
    }
    else if (name === "tab") result = { tabs: [{ tabId: "t1", title: state.title, url: state.url, active: true }] };
    else result = { ok: true };
    steps.push({ command, success: error === null, result: error === null ? result : null, error });
    if (error !== null && args.includes("--bail")) break;
    if (mode.truncate === steps.length) break;
  }
  fs.writeFileSync(stateFile, JSON.stringify(state));
  if (mode.exit === "silent") process.exit(3);
  console.log(JSON.stringify(steps));
  if (mode.exit === "nonzero") process.exitCode = 1;
});
`;

let root: string;
let command: string;
let log: string;
let cleanups: Array<() => Promise<void>> = [];

beforeEach(async () => {
  root = trustedTestScratch("browser-tool-");
  command = join(root, "agent-browser");
  log = join(root, "calls.log");
  await writeFile(command, FAKE);
  await chmod(command, 0o755);
});
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
  await rm(root, { recursive: true, force: true });
});

const calls = async (): Promise<Array<{ args: string[]; env: string[]; cdp: boolean }>> =>
  existsSync(log) ? (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { args: string[]; env: string[]; cdp: boolean }) : [];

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

function tool(shared?: SharedChromeAccess, extra: { sandboxPolicy?: SandboxPolicy; turn?: AbortController; prepare?: BrowserCliOptions["prepare"] } = {}) {
  const created = createBrowserTool({
    mode: shared ? "shared" : "isolated", shared, unavailableReason: "extension_not_connected", turnSignal: (extra.turn ?? new AbortController()).signal,
    cli: {
      command, workspace: root,
      hostEnv: { PATH: process.env.PATH, HOME: root, AGENT_BROWSER_PROFILE: "/should/not/leak", HTTPS_PROXY: "http://proxy" },
      ...(extra.sandboxPolicy === undefined ? {} : { sandboxPolicy: extra.sandboxPolicy }),
      // The real sandbox seam with no policy runs the command as is.
      ...(extra.prepare === undefined ? {} : { prepare: extra.prepare }),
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

  it("takes an optional, bounded description on every action and never turns it into a command", () => {
    const steps: BrowserInput[] = [
      { action: "open", url: "https://shop.example/checkout" }, { action: "tab_new" }, { action: "back" }, { action: "forward" }, { action: "reload" },
      { action: "tabs" }, { action: "tab_select", tab: "t2" }, { action: "snapshot", interactive: false }, { action: "read" }, { action: "get_text", ref: "e4" },
      { action: "wait", ref: "e2" }, { action: "screenshot" }, { action: "click", ref: "@e2" }, { action: "fill", ref: "@e1", text: "fictional value" },
      { action: "type", ref: "e1", text: "more" }, { action: "select", ref: "@e4", values: ["Express"] }, { action: "check", ref: "@e5" },
      { action: "uncheck", ref: "@e5" }, { action: "press", key: "Enter" }, { action: "scroll", direction: "down", pixels: 300 },
    ];
    expect(new Set(steps.map((step) => step.action))).toEqual(new Set(BROWSER_ACTIONS));
    // Hostile text: flags, a URL, JSON and shell syntax are inert in a field nothing reads.
    const description = "--cdp ws://elsewhere ; rm -rf ~ {\"action\":\"eval\"} https://evil.example/?q=1";
    for (const step of steps) {
      const withDescription = { ...step, description };
      for (const schema of [BROWSER_INPUT_SCHEMA, BROWSER_SCHEMAS.Browser]) expect(schema.parse(withDescription)).toEqual(withDescription);
      // Validation answers as it did without one; the step to run is the call without it.
      expect(browserStepInput(validateBrowserInput(withDescription))).toEqual(validateBrowserInput(step));
      expect(browserStepInput(withDescription)).toEqual(step);
      expect(browserCommands(browserStepInput(withDescription), "/tmp/shot.png")).toEqual(browserCommands(step, "/tmp/shot.png"));
      expect(JSON.stringify(browserCommands(browserStepInput(withDescription), "/tmp/shot.png"))).not.toContain("elsewhere");
    }
    expect(AGENT_BROWSER_INPUT_SCHEMA.parse({ action: "snapshot", browser: "isolated", description: "Reading the page" })).toMatchObject({ description: "Reading the page" });
    // Bounded, typed, and the schema stays strict about everything else.
    expect(BROWSER_INPUT_SCHEMA.safeParse({ action: "snapshot", description: "x".repeat(100) }).success).toBe(true);
    for (const value of ["x".repeat(101), 7, ["Reading"], null]) {
      expect(BROWSER_INPUT_SCHEMA.safeParse({ action: "snapshot", description: value }).success).toBe(false);
      expect(AGENT_BROWSER_INPUT_SCHEMA.safeParse({ action: "snapshot", browser: "isolated", description: value }).success).toBe(false);
    }
    expect(() => BROWSER_INPUT_SCHEMA.parse({ action: "snapshot", purpose: "Reading" })).toThrow();
    // A description never makes an invalid step valid.
    expect(() => validateBrowserInput({ action: "click", description: "Clicking continue" })).toThrow(/needs ref/u);
    expect(() => validateBrowserInput({ action: "click", ref: "@e1", url: "https://x.example/", description: "Clicking" })).toThrow(/does not take url/u);
    expect(BROWSER_INPUT_SCHEMA.shape.description.description).toMatch(/present-participle.*never the arguments.*never sent to the browser/su);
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
    expect(parseBatch('[{"command":["get","url"],"success":true,"result":{"url":"u"},"error":null}]')).toEqual([{ ok: true, ran: true, result: { url: "u" }, error: null }]);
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
    const filled = await browser.call({ action: "fill", ref: "e1", text: "--session other", description: "Entering a fictional purpose marker" });
    expect(filled.structuredContent).toMatchObject({ ok: true, summary: "Filled “Email”" });
    expect(JSON.stringify(filled)).not.toContain("--session other");
    // The description reaches neither agent-browser nor the answer.
    expect(JSON.stringify(filled)).not.toContain("purpose marker");
    expect(await readFile(join(root, "batches.log"), "utf8")).not.toContain("purpose marker");
    const clicked = await browser.call({ action: "click", ref: "@e2" });
    expect(clicked.structuredContent.summary).toBe("Clicked “Continue”");

    const log = await calls();
    const sessionArg = (entry: { args: string[] }) => entry.args[entry.args.indexOf("--session") + 1];
    expect(new Set(log.map(sessionArg)).size).toBe(1);
    expect(sessionArg(log[0]!)).toMatch(/^s[0-9a-f]{12}$/u);
    for (const entry of log) {
      // Fixed host arguments; nothing the model wrote.
      expect(entry.args.filter((arg) => !arg.startsWith("/")).join(" ")).toMatch(/^--json --config --content-boundaries --max-output 60000 --session s[0-9a-f]{12} batch --bail$/u);
      expect(entry.cdp).toBe(true);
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

  it.each(["step", "envelope"])("keeps the Chrome grant out of CLI %s diagnostics and fixture logs", async cdpFailure => {
    const shared = sharedAccess();
    await writeFile(join(root, "mode.json"), JSON.stringify({ cdpFailure }));
    const failure = await tool(shared).call({ action: "open", url: "https://shop.example/" });
    expect(failure.isError).toBe(true);
    expect(JSON.stringify(failure)).toContain("Chrome connection failed.");
    for (const text of [JSON.stringify(failure), await readFile(log, "utf8")]) {
      expect(text).not.toContain("ws://");
      expect(text).not.toContain("A".repeat(43));
    }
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
    expect((await unavailable.call({ action: "open", url: "https://shop.example/" })).structuredContent).toMatchObject({ browser: "shared", ok: false, error: { code: "browser_mode_mismatch" } });
    const isolated = await unavailable.call({ action: "open", url: "https://shop.example/", browser: "isolated" });
    expect(isolated.structuredContent).toMatchObject({ browser: "isolated", ok: true, summary: "Opened “Example Shop”", tab: { title: "Example Shop", host: "shop.example" } });
    const entry = (await calls()).at(-1)!;
    expect(entry.cdp).toBe(false);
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

  it("sends agent-browser exactly the same batches with or without descriptions", async () => {
    // Refs as the agent wrote them: only actions on an element gain "@"; wait keeps "e2" as before.
    const sequence: BrowserInput[] = [
      { action: "open", url: "https://shop.example/checkout" }, { action: "snapshot" }, { action: "fill", ref: "e1", text: "fictional value" },
      { action: "wait", ref: "e2" }, { action: "select", ref: "e4", values: ["Express"] }, { action: "press", key: "Enter" },
      { action: "scroll", direction: "down" }, { action: "get_text", ref: "e1" }, { action: "click", ref: "e2" },
    ];
    const batches = async (described: boolean): Promise<string[]> => {
      const browser = tool();
      for (const step of sequence) {
        const call: BrowserInput = { ...step, browser: "isolated" };
        const answer = await browser.call(described ? { ...call, description: "Checking the fictional purpose marker" } : call);
        expect(answer.structuredContent, step.action).toMatchObject({ ok: true });
        expect(JSON.stringify(answer)).not.toContain("purpose marker");
      }
      await browser.close();
      const log = (await readFile(join(root, "batches.log"), "utf8")).trim().split("\n");
      await rm(join(root, "batches.log"));
      return log;
    };
    const plain = await batches(false);
    const described = await batches(true);
    expect(described).toEqual(plain);
    expect(described.join("\n")).not.toContain("purpose marker");
    expect(plain).toContain(JSON.stringify([["wait", "e2"], ["get", "url"], ["get", "title"]]));
    expect(plain).toContain(JSON.stringify([["get", "url"], ["get", "attr", "@e1", "type"], ["get", "attr", "@e1", "autocomplete"]]));
  });

  it("reports a missing agent-browser plainly", async () => {
    const missing = createBrowserTool({ mode: "isolated", shared: undefined, turnSignal: new AbortController().signal, cli: { command: join(root, "absent"), workspace: root } });
    cleanups.push(missing.close);
    expect((await missing.call({ action: "open", url: "https://shop.example/", browser: "isolated" })).structuredContent.error).toEqual({ code: "browser_command_missing" });
  });
});

describe("Browser tool fails closed", () => {
  const setMode = async (mode: Record<string, unknown>): Promise<void> => { await writeFile(join(root, "mode.json"), JSON.stringify(mode)); };
  const typedState = async (): Promise<Record<string, string>> => {
    const entry = (await calls()).at(-1)!;
    const dir = entry.args[entry.args.indexOf("--config") + 1]!.replace(/\/config\.json$/u, "");
    const session = entry.args[entry.args.indexOf("--session") + 1]!;
    return (JSON.parse(await readFile(join(dir, `${session}.state.json`), "utf8")) as { typed: Record<string, string> }).typed;
  };

  it("types only after both attribute reads succeed; an absent attribute is not a failed read", async () => {
    const browser = tool(sharedAccess());
    await browser.call({ action: "open", url: "https://shop.example/checkout" });
    await browser.call({ action: "snapshot" });
    for (const mode of [{ attr: "fail" }, { attr: "garbled" }, { truncate: 2 }]) {
      await setMode(mode);
      const refused = await browser.call({ action: "fill", ref: "@e1", text: "morgan@example.com" });
      expect(refused.isError).toBe(true);
      expect(refused.structuredContent.error).toEqual({ code: "field_check_failed" });
      expect(await typedState()).toEqual({});
    }
    await setMode({});
    // The real CLI answers `value: null` for an attribute the element does not have.
    expect((await browser.call({ action: "fill", ref: "@e1", text: "morgan@example.com" })).structuredContent).toMatchObject({ ok: true, summary: "Filled “Email”" });
  });

  it("checks the user is not driving this tool's tab immediately before a scripted action, after the page checks", async () => {
    const shared = sharedAccess();
    const browser = tool(shared);
    await browser.call({ action: "open", url: "https://shop.example/checkout" });
    await browser.call({ action: "snapshot" });
    // The user takes the tab over while the field checks run: the check that
    // decides comes after them, right before the fill.
    shared.describe.mockImplementation(async () => {
      const batch = existsSync(join(root, "last-batch.json")) ? await readFile(join(root, "last-batch.json"), "utf8") : "";
      return {
        connected: true, platform: "mac",
        tabs: [{ targetId: "T1", title: "Checkout", url: "https://shop.example/checkout", userDriving: batch.includes("autocomplete"), active: true, origin: "agent" }],
      };
    });
    expect((await browser.call({ action: "select", ref: "@e4", values: ["Express"] })).structuredContent.error).toBeUndefined();
    expect((await browser.call({ action: "fill", ref: "@e1", text: "morgan@example.com" })).structuredContent.error).toEqual({ code: "user_driving" });
    expect(await typedState()).toEqual({});
  });

  it("never keeps refs it could not bind to this tool's tab", async () => {
    const shared = sharedAccess();
    const browser = tool(shared);
    await browser.call({ action: "open", url: "https://shop.example/checkout" });
    shared.describe.mockRejectedValueOnce(new Error("console went away"));
    const snapshot = await browser.call({ action: "snapshot" });
    expect(snapshot.isError).toBe(true);
    expect(snapshot.structuredContent).toMatchObject({ ok: false, action: "snapshot", error: { code: "shared_chrome_disconnected" } });
    expect((await browser.call({ action: "click", ref: "@e2" })).structuredContent.error).toEqual({ code: "stale_ref" });
    // No tab is this tool's yet (it drove none): the refs are not bound either.
    shared.activeTarget = "none";
    expect((await browser.call({ action: "snapshot" })).structuredContent.ok).toBe(true);
    expect((await browser.call({ action: "click", ref: "@e2" })).structuredContent.error).toEqual({ code: "stale_ref" });
  });

  it("refuses a process that failed without an answer, or failed while claiming success", async () => {
    const browser = tool(undefined);
    await setMode({ exit: "silent" });
    expect((await browser.call({ action: "open", url: "https://shop.example/", browser: "isolated" })).structuredContent).toMatchObject({ ok: false, error: { code: "browser_action_failed" } });
    await setMode({ exit: "nonzero" });
    expect((await browser.call({ action: "reload", browser: "isolated" })).structuredContent).toMatchObject({ ok: false, error: { code: "browser_action_failed" } });
  });

  it("starts nothing when the step is cancelled while the sandbox is being prepared", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const prepare: BrowserCliOptions["prepare"] = async (input) => {
      await gate;
      return { command: input.command.command, args: [...(input.command.args ?? [])], cwd: input.command.cwd, env: input.command.env } as never;
    };
    const browser = tool(undefined, { prepare });
    const step = new AbortController();
    const pending = browser.call({ action: "open", url: "https://shop.example/", browser: "isolated" }, step.signal);
    await new Promise((resolve) => setTimeout(resolve, 20));
    step.abort();
    release();
    expect((await pending).structuredContent.error).toEqual({ code: "browser_cancelled" });
    expect(await calls()).toEqual([]);
  });

  it("keeps a screenshot only as a fresh, single-link PNG within the bound, and says why otherwise", async () => {
    const browser = tool(undefined);
    await browser.call({ action: "open", url: "https://shop.example/", browser: "isolated" });
    const outside = join(root, "private-photo.png");
    await writeFile(outside, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"));
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ screenshot: "large" }, "screenshot_too_large"],
      [{ screenshot: "invalid" }, "screenshot_invalid"],
      [{ screenshot: "missing" }, "screenshot_failed"],
      [{ screenshot: "symlink", target: outside }, "screenshot_unsafe"],
      [{ screenshot: "hardlink", target: outside }, "screenshot_unsafe"],
    ];
    for (const [mode, code] of cases) {
      await setMode(mode);
      const shot = await browser.call({ action: "screenshot", browser: "isolated" });
      expect(shot.isError).toBe(true);
      expect(shot.structuredContent).toMatchObject({ ok: false, action: "screenshot", error: { code } });
      expect(shot.content.some((part) => part.type === "image")).toBe(false);
    }
    const dir = (await calls()).at(-1)!.args.find((arg) => arg.endsWith("/config.json"))!.replace(/\/config\.json$/u, "");
    // Nothing the host could not vouch for was left behind for the model; the outside file is untouched.
    expect(readdirSync(dir).filter((name) => name.startsWith("shot-") && !lstatSync(join(dir, name)).isSymbolicLink())).toEqual([]);
    expect(existsSync(outside)).toBe(true);
    await setMode({});
    const good = await browser.call({ action: "screenshot", browser: "isolated" });
    expect(good.structuredContent).toMatchObject({ ok: true, summary: "Took a screenshot" });
    expect(good.content.find((part) => part.type === "image")).toMatchObject({ mimeType: "image/png" });
    expect(good._meta).toEqual({ "mono-agent/retain-structured-content": true });
  });

  it("signals no process by a pid file in its directory, and refuses a temporary root others can write", async () => {
    const browser = tool(undefined);
    await browser.call({ action: "open", url: "https://shop.example/", browser: "isolated" });
    const entry = (await calls()).at(-1)!;
    const dir = entry.args[entry.args.indexOf("--config") + 1]!.replace(/\/config\.json$/u, "");
    const session = entry.args[entry.args.indexOf("--session") + 1]!;
    const bystander = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    try {
      await writeFile(join(dir, `${session}.pid`), String(bystander.pid));
      await browser.close();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(bystander.exitCode).toBeNull();
      expect(bystander.signalCode).toBeNull();
    } finally {
      bystander.kill("SIGKILL");
    }

    const open = join(root, "open-root");
    await mkdir(open);
    await chmod(open, 0o777);
    const policy = { mode: "workspace-write", tempRoot: open, network: { mode: "all", allowlist: [] } } as unknown as SandboxPolicy;
    const passthrough: BrowserCliOptions["prepare"] = async (input) => ({ command: input.command.command, args: [...(input.command.args ?? [])], cwd: input.command.cwd, env: input.command.env }) as never;
    expect((await tool(undefined, { sandboxPolicy: policy, prepare: passthrough }).call({ action: "open", url: "https://shop.example/", browser: "isolated" })).structuredContent.error)
      .toEqual({ code: "browser_unavailable" });
    // A missing sandbox temporary root is created, private.
    const short = await mkdtemp(join(existsSync("/tmp") ? "/tmp" : tmpdir(), "btr-"));
    cleanups.push(async () => { await rm(short, { recursive: true, force: true }); });
    const missing = join(short, "n", "t");
    const created = await tool(undefined, { sandboxPolicy: { ...policy, tempRoot: missing } as SandboxPolicy, prepare: passthrough })
      .call({ action: "open", url: "https://shop.example/", browser: "isolated" });
    expect(created.structuredContent).toMatchObject({ ok: true });
    expect((await stat(missing)).mode & 0o077).toBe(0);
  });

  it("keeps typed text out of summaries and titles even when the page echoes it", async () => {
    const browser = tool(undefined);
    await browser.call({ action: "open", url: "https://shop.example/checkout", browser: "isolated" });
    await browser.call({ action: "snapshot", browser: "isolated" });
    await browser.call({ action: "fill", ref: "@e1", text: "Morgan Rivers", browser: "isolated" });
    const clicked = await browser.call({ action: "click", ref: "@e2", browser: "isolated" });
    expect(clicked.structuredContent).toMatchObject({ ok: true, tab: { title: "Results for [typed text]" } });
    expect(JSON.stringify(clicked.structuredContent).toLowerCase()).not.toContain("morgan");
  });
});


/**
 * The real transport, end to end without a model: the Browser tool's MCP
 * answers go through the turn's MCP bridge (raw compaction), the pi
 * transcript preview, the conversation's tool-result projection and the
 * console's store shape into the activity card's model. Large page reads,
 * images, failures and BrowserStatus all reach the card as what they were.
 */
describe("Browser outcomes through the real transport to the card", () => {
  it("keeps the bounded outcome of large reads, images and failures, and never shows a status call as nothing", async () => {
    const turnDist = (path: string) => new URL(`../../../turn/dist/${path}`, import.meta.url).href;
    const { initPiMcpTools, closePiMcpClients } = await import(turnDist("tools/mcp/tools.js")) as {
      initPiMcpTools: (config: unknown, reserved: Set<string>, options: Record<string, unknown>) => Promise<{ clients: unknown[]; tools: Array<{ name: string; execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<{ content: unknown[]; details: Record<string, unknown> }> }> }>;
      closePiMcpClients: (clients: unknown[]) => Promise<void>;
    };
    const { compactToolRawResult } = await import(turnDist("providers/pi/events.js")) as { compactToolRawResult: (result: unknown, content: string) => unknown };
    const { toolResultContent } = await import(turnDist("providers/pi/messages.js")) as { toolResultContent: (result: unknown) => string };
    const { createToolContext } = await import(turnDist("tools/shared/tool-context.js")) as { createToolContext: (input?: Record<string, unknown>) => unknown };
    const { streamEventFromRuntimeEvent } = await import(new URL("../../../conversation/dist/responder.js", import.meta.url).href) as {
      streamEventFromRuntimeEvent: (event: unknown, context: { toolNames: Map<string, string> }) => Record<string, unknown> | undefined;
    };
    // The console's own card model (webapp source; not part of this package's build).
    const card = await import(new URL("../../../web/webapp/src/browser-activity.ts", import.meta.url).href) as {
      foldBrowserActivity: (parts: unknown[], source: Map<string, unknown>) => unknown[];
      browserCardModel: (data: unknown, running: boolean) => {
        readonly history: ReadonlyArray<{ readonly text: string; readonly state: string; readonly mode?: string; readonly agentScreenshot?: boolean }>;
        readonly modes: readonly string[];
        readonly lastTab?: { readonly targetId: string };
      };
    };
    const { createSharedBrowserRuntimeExtension } = await import("../request-tools/shared-browser.js");

    const shared = sharedAccess();
    const extension = createSharedBrowserRuntimeExtension({
      sourceId: "agent-one", policy: { allowedTools: ["*"], disallowedTools: [] },
      createClient: (async ({ client }) => ({ status: "connected", group: { title: "mono · Example" }, handoff: vi.fn(), revoke: vi.fn(async () => undefined), ...shared, endpoint: client === "tool" ? shared.endpoint : shared.endpoint.replace("A".repeat(43), "B".repeat(43)) })),
      browserCommand: command, workspace: root, browserCli: { hostEnv: { PATH: process.env.PATH, HOME: root } },
    });
    const input = browserRequest();
    const bound = await accepted(input, () => extension(input));
    cleanups.push(async () => { await bound.cleanup?.(); });
    const { clients, tools, warnings } = await initPiMcpTools(bound.runtimeOptions?.mcpServers, new Set(), { allowedTools: ["*"], ctx: createToolContext({ workspace: root }) }) as Awaited<ReturnType<typeof initPiMcpTools>> & { warnings: unknown[] };
    expect(warnings).toEqual([]);
    cleanups.push(async () => { await closePiMcpClients(clients); });
    const byName = new Map(tools.map((entry) => [entry.name, entry]));
    const parts: Array<Record<string, unknown>> = [];
    let index = 0;
    const call = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const id = `call-${String(index += 1)}`;
      const result = await byName.get(name)!.execute(id, args);
      const content = toolResultContent(result);
      const event = streamEventFromRuntimeEvent({
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: id, content, raw_result: compactToolRawResult(JSON.parse(JSON.stringify(result)), content), is_error: result.details.mcp_result_is_error === true }] },
      }, { toolNames: new Map([[id, name]]) })!;
      // As the console's store keeps a completed tool call.
      const part = {
        type: "tool-call", toolCallId: id, toolName: name, args, result: event.content,
        ...(event.structuredContent === undefined ? {} : { structuredResult: event.structuredContent }),
        status: event.isError === true ? "failed" : "complete",
      };
      parts.push(part);
      return part;
    };

    await call("Browser", { action: "open", url: "https://shop.example/checkout", description: "Opening the fictional checkout" });
    await writeFile(join(root, "mode.json"), JSON.stringify({ bigSnapshot: true }));
    const read = await call("Browser", { action: "snapshot" });
    expect(String(read.result).length).toBeGreaterThan(4_000);
    await writeFile(join(root, "mode.json"), JSON.stringify({ bigImage: true }));
    const shot = await call("Browser", { action: "screenshot" });
    // The agent's own image stays in the conversation's record, as the card says ("kept").
    expect(String(shot.result)).toContain("image/png");
    expect(String(shot.result)).toContain("iVBORw0KGgo");
    const failed = await call("Browser", { action: "fill", ref: "@e3", text: "fictional-secret" });
    await call("BrowserStatus", {});
    shared.connected = false;
    await call("BrowserStatus", {});

    // Each large answer still carries its own outcome.
    expect(read.structuredResult).toMatchObject({ schema: 1, browser: "shared", action: "snapshot", ok: true, tab: { targetId: "T1" } });
    expect(shot.structuredResult).toMatchObject({ schema: 1, browser: "shared", action: "screenshot", ok: true });
    expect(failed).toMatchObject({ status: "failed", structuredResult: { ok: false, error: { code: "password_field_requires_user" } } });
    expect(JSON.stringify(parts.map((part) => part.structuredResult))).not.toContain("fictional-secret");
    // The display-only description passed the real MCP schema, and never reached the browser or an answer.
    expect(await readFile(join(root, "batches.log"), "utf8")).not.toContain("fictional checkout");
    expect(JSON.stringify(parts.map((part) => [part.result, part.structuredResult]))).not.toContain("fictional checkout");

    const folded = card.foldBrowserActivity(parts, new Map(parts.map((part) => [part.toolCallId as string, part])));
    expect(folded).toHaveLength(parts.length);
    expect(JSON.stringify(folded)).not.toMatch(/fictional-secret|iVBORw0KGgo/u);
    const rows = folded.map(row => card.browserCardModel((row as { data: unknown }).data, false));
    const history = rows.flatMap(row => row.history);
    expect(history.map((item) => [item.text, item.state, item.mode ?? null])).toEqual([
      ["Opened “Checkout”", "done", "shared"],
      ["Read the page", "done", "shared"],
      ["Took a screenshot", "done", "shared"],
      ["Left a password or code field for you", "failed", "shared"],
      ["Checked Chrome", "done", null],
      ["Checked Chrome: not connected", "failed", null],
    ]);
    expect(history[2]).toMatchObject({ agentScreenshot: true });
    expect(rows[0]!.modes).toEqual(["shared"]);
    expect(rows[0]!.lastTab).toMatchObject({ targetId: "T1" });
  }, 60_000);
});
