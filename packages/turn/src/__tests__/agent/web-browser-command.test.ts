import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Nothing here starts a process: every launch is recorded by a stand-in for
// the process runner and answered with fictional output. Workspaces live in
// the test's own temporary directory.
const launches = vi.hoisted(() => [] as Array<{ command: string; args: readonly string[]; env: Readonly<Record<string, string | undefined>> }>);
const onLaunch = vi.hoisted(() => ({ current: (_args: readonly string[]) => {} }));
vi.mock("../../tools/commands/process-runner.js", async (original) => ({
  ...await original<typeof import("../../tools/commands/process-runner.js")>(),
  runPreparedProcess: vi.fn(async (prepared: { command: string; args: string[]; env: Record<string, string | undefined> }) => {
    launches.push({ command: prepared.command, args: prepared.args, env: prepared.env });
    onLaunch.current(prepared.args);
    const stdout = prepared.args.includes("read") ? JSON.stringify({ text: "# Rendered\n\nFictional garden notes" })
      : prepared.args.includes("title") ? JSON.stringify({ text: "Garden notes" })
        : prepared.args.includes("get") ? JSON.stringify({ text: "https://example.com/page" }) : "";
    return { code: 0, signal: null, stdout, stderr: "", timedOut: false, aborted: false, bufferExceeded: false, spawnError: null };
  }),
}));

import { renderWithAgentBrowser, type WebBrowserCommandResolver } from "../../tools/web/web-browser-render.js";
import { performWebFetch } from "../../tools/web/web-fetch.js";
import { createWebToolController } from "../../tools/web/web-controller.js";

let workspace: string;
let prepared: Array<{ command: string; args: readonly string[]; env: Record<string, string | undefined> }>;
let cleanups: number;
beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "web-browser-command-"));
  launches.length = 0;
  onLaunch.current = () => {};
  prepared = [];
  cleanups = 0;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(workspace, { recursive: true, force: true });
});

/** The sandbox seam: records each prepared launch and hands its environment through unchanged. */
const sandbox = {
  mergePolicies: (_configured: unknown, request: unknown) => request,
  networkAllowsUrl: () => true,
  async prepareCommand({ command }: { command: { command: string; args: string[]; cwd: string; env: Record<string, string | undefined> } }) {
    prepared.push({ command: command.command, args: command.args, env: command.env });
    return { command: command.command, args: command.args, cwd: command.cwd, env: command.env, cleanup: async () => { cleanups += 1; } };
  },
};
const ctx = () => ({ workspace, sandbox }) as unknown as import("../../tools/shared/tool-context.js").ToolContext;
const steps = (list: ReadonlyArray<{ args: readonly string[] }>) => list.map(({ args }) => {
  const at = args.indexOf("--json");
  return args.slice(at + 1).join(" ").replace(/https:\/\/\S+/u, "<url>");
});
const RENDER = ["open <url>", "wait --load domcontentloaded", "get url", "get title", "read", "close"];
const leftovers = () => readdirSync(workspace).filter((name) => name.startsWith(".mono-agent-web-"));

describe("one agent-browser selection per render", () => {
  it("keeps a configured command and the standalone default exactly as before", async () => {
    const resolver = vi.fn<WebBrowserCommandResolver>();
    await renderWithAgentBrowser("https://example.com/page", { browserCommand: "/opt/example/bin/agent-browser", browserCommandResolver: resolver, ctx: ctx() });
    await renderWithAgentBrowser("https://example.com/page", { ctx: ctx() });
    expect(resolver).not.toHaveBeenCalled();
    expect(launches.map(({ command }) => command)).toEqual([...Array(6).fill("/opt/example/bin/agent-browser"), ...Array(6).fill("agent-browser")]);
    expect(steps(launches)).toEqual([...RENDER, ...RENDER]);
  });

  it("selects once before anything exists and launches every step, close included, with that command after a recheck of the exact launch environment", async () => {
    const checked: Array<Readonly<Record<string, string | undefined>>> = [];
    const resolver = vi.fn<WebBrowserCommandResolver>(async ({ env }) => {
      // Selected before the render's private directory or any launch exists.
      expect(leftovers()).toEqual([]);
      expect(prepared).toEqual([]);
      expect(env.PATH).toBe(process.env.PATH);
      return { command: "/opt/example/own/agent-browser", unchanged: async (launch) => { checked.push(launch); return true; } };
    });
    const rendered = await renderWithAgentBrowser("https://example.com/page", { browserCommandResolver: resolver, ctx: ctx() });
    expect(rendered).toMatchObject({ text: expect.stringContaining("Fictional garden notes"), title: "Garden notes" });
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(prepared.map(({ command }) => command)).toEqual(Array(6).fill("/opt/example/own/agent-browser"));
    expect(launches.map(({ command }) => command)).toEqual(Array(6).fill("/opt/example/own/agent-browser"));
    expect(steps(launches)).toEqual(RENDER);
    // One recheck per launch, with exactly the environment that launch received.
    expect(checked).toEqual(launches.map(({ env }) => env));
    expect(checked.every(Object.isFrozen)).toBe(true);
    expect(cleanups).toBe(6);
    expect(leftovers()).toEqual([]);
  });

  it("rechecks against the PATH each launch actually receives after it changes mid-render", async () => {
    vi.stubEnv("PATH", "/opt/example/first-bin");
    const paths: Array<string | undefined> = [];
    onLaunch.current = (args) => { if (args.includes("open")) vi.stubEnv("PATH", "/opt/example/second-bin"); };
    const resolver: WebBrowserCommandResolver = async ({ env }) => {
      paths.push(env.PATH);
      return { command: "/opt/example/own/agent-browser", unchanged: async (launch) => { paths.push(launch.PATH); return true; } };
    };
    await renderWithAgentBrowser("https://example.com/page", { browserCommandResolver: resolver, ctx: ctx() });
    expect(paths).toEqual(["/opt/example/first-bin", "/opt/example/first-bin", ...Array(5).fill("/opt/example/second-bin")]);
    expect(launches.map(({ env }) => env.PATH)).toEqual(paths.slice(1));
  });

  it("launches nothing more once the selection no longer holds, not even close, and still cleans up", async () => {
    let checks = 0;
    const unregister = vi.fn();
    const registerCleanup = vi.fn(() => unregister);
    const resolver: WebBrowserCommandResolver = async () => ({ command: "/opt/example/own/agent-browser", unchanged: async () => ++checks === 1 });
    await expect(renderWithAgentBrowser("https://example.com/page", { browserCommandResolver: resolver, ctx: ctx(), registerCleanup }))
      .rejects.toMatchObject({ code: "browser_render_failed", message: "agent-browser changed during rendering and was not launched" });
    expect(steps(launches)).toEqual(["open <url>"]);
    // The refused wait and the refused close were prepared and released, never launched.
    expect(steps(prepared)).toEqual(["open <url>", "wait --load domcontentloaded", "close"]);
    expect(cleanups).toBe(3);
    expect(unregister).toHaveBeenCalledTimes(1);
    expect(leftovers()).toEqual([]);
    // A recheck that throws refuses the same way.
    launches.length = 0;
    await expect(renderWithAgentBrowser("https://example.com/page", { ctx: ctx(),
      browserCommandResolver: async () => ({ command: "/opt/example/own/agent-browser", unchanged: async () => { throw new Error("/opt/example/private"); } }) }))
      .rejects.toMatchObject({ code: "browser_render_failed" });
    expect(launches).toEqual([]);
  });

  it("refuses the render when the host refuses, without creating, launching or naming anything", async () => {
    const registerCleanup = vi.fn(() => () => {});
    const failure = await renderWithAgentBrowser("https://example.com/page", { ctx: ctx(), registerCleanup,
      browserCommandResolver: async () => { throw new Error("refused /opt/example/private/agent-browser"); } }).then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ code: "browser_render_failed", message: "agent-browser could not be selected for rendering" });
    expect(prepared).toEqual([]);
    expect(launches).toEqual([]);
    expect(registerCleanup).not.toHaveBeenCalled();
    expect(leftovers()).toEqual([]);
    for (const selected of [undefined, { command: "" }]) {
      await expect(renderWithAgentBrowser("https://example.com/page", { ctx: ctx(), browserCommandResolver: async () => selected as never }))
        .rejects.toMatchObject({ code: "browser_render_failed" });
    }
    expect(launches).toEqual([]);
  });

  it("keeps cancellation: a render cancelled while selecting or rechecking launches nothing further", async () => {
    const controller = new AbortController();
    await expect(renderWithAgentBrowser("https://example.com/page", { ctx: ctx(), signal: controller.signal,
      browserCommandResolver: async () => { controller.abort(new Error("cancelled")); throw new Error("cancelled"); } }))
      .rejects.toThrow("agent-browser was aborted");
    expect(prepared).toEqual([]);
    const later = new AbortController();
    let checks = 0;
    await expect(renderWithAgentBrowser("https://example.com/page", { ctx: ctx(), signal: later.signal,
      browserCommandResolver: async () => ({ command: "/opt/example/own/agent-browser", unchanged: async () => { if (++checks === 2) later.abort(); return true; } }) }))
      .rejects.toThrow("agent-browser was aborted");
    // Open ran; the cancelled wait never launched; close still ran with the same command.
    expect(steps(launches)).toEqual(["open <url>", "close"]);
    expect(launches.map(({ command }) => command)).toEqual(Array(2).fill("/opt/example/own/agent-browser"));
  });

  it("counts selection and rechecks against the render deadline, while close keeps its own budget", async () => {
    const start = Date.now();
    const now = vi.spyOn(Date, "now").mockImplementation(() => start);
    let checks = 0;
    // The deadline passes during the second launch's recheck: that step never launches.
    await expect(renderWithAgentBrowser("https://example.com/page", { ctx: ctx(),
      browserCommandResolver: async () => ({ command: "/opt/example/own/agent-browser", unchanged: async () => {
        if (++checks === 2) now.mockImplementation(() => start + 60_000);
        return true;
      } }) })).rejects.toThrow(/timed out/u);
    expect(steps(launches)).toEqual(["open <url>", "close"]);
    // The deadline passes while selecting: nothing is created or launched.
    launches.length = 0;
    now.mockImplementation(() => start);
    await expect(renderWithAgentBrowser("https://example.com/page", { ctx: ctx(),
      browserCommandResolver: async () => { now.mockImplementation(() => start + 60_000); return { command: "/opt/example/own/agent-browser" }; } }))
      .rejects.toThrow(/timed out/u);
    expect(launches).toEqual([]);
    expect(leftovers()).toEqual([]);
  });
});

describe("WebFetch hands only an omitted command to the host", () => {
  const renderer = () => vi.fn(async (_url: string, _options: Record<string, unknown>) => ({ text: "# Rendered\n\nFictional garden notes with enough readable text to count as evidence.", finalUrl: "https://example.com/page", title: "Garden notes" }));
  const resolver: WebBrowserCommandResolver = async () => ({ command: "agent-browser" });

  it.each([
    ["an omitted command with a host resolver", {}, resolver, { browserCommandResolver: resolver }],
    ["an omitted command without one (standalone)", {}, undefined, { browserCommand: "agent-browser" }],
    ["a null command without one, as before", { browserCommand: null }, undefined, { browserCommand: "agent-browser" }],
    ["a configured agent-browser", { browserCommand: "agent-browser" }, resolver, { browserCommand: "agent-browser" }],
    ["a configured path", { browserCommand: " /opt/example/bin/agent-browser " }, resolver, { browserCommand: "/opt/example/bin/agent-browser" }],
  ] as const)("passes %s through as is", async (_name, configured, browserCommandResolver, expected) => {
    const browserRenderer = renderer();
    const result = await performWebFetch({ url: "https://example.com/page", render: "always" }, { ctx: ctx(),
      fetchConfig: { render: "auto", ...configured }, browserRenderer: browserRenderer as never,
      ...(browserCommandResolver === undefined ? {} : { browserCommandResolver }) });
    expect(result.error).not.toBe(true);
    const options = browserRenderer.mock.calls[0]![1];
    expect(options).toMatchObject(expected);
    expect("browserCommand" in options && "browserCommandResolver" in options).toBe(false);
  });

  it("never selects without rendering: configuration keeps it off, or the static page was enough", async () => {
    const paragraph = "Fictional garden notes about tomatoes, beans and compost, written out in full so the static page reads as an ordinary article. ";
    const page = `<html><head><title>Garden notes</title></head><body><main><article><h1>Garden notes</h1>${`<p>${paragraph.repeat(4)}</p>`.repeat(6)}</article></main></body></html>`;
    for (const [fetchConfig, render] of [[{ render: "never" }, "always"], [{ render: "auto" }, undefined]] as const) {
      const browserRenderer = renderer();
      const browserCommandResolver = vi.fn(resolver);
      const fetchImpl = vi.fn(async () => new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } }));
      const result = await performWebFetch({ url: "https://example.com/page", ...(render === undefined ? {} : { render }) }, { ctx: ctx(), fetchConfig,
        browserRenderer: browserRenderer as never, browserCommandResolver, fetchImpl: fetchImpl as never, retryDelaysMs: [] });
      expect(result.error).not.toBe(true);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(browserRenderer).not.toHaveBeenCalled();
      expect(browserCommandResolver).not.toHaveBeenCalled();
    }
  });

  it("is threaded from the run's web controller", async () => {
    const browserRenderer = renderer();
    const controller = createWebToolController({ fetchConfig: { render: "auto" }, browserCommandResolver: resolver, browserRenderer, ctx: ctx() });
    try {
      await controller.fetch({ url: "https://example.com/page", render: "always" });
    } finally { await controller.close(); }
    expect(browserRenderer.mock.calls[0]![1]).toMatchObject({ browserCommandResolver: resolver });
  });
});
