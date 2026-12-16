import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AgentEntryScope } from "@mono-agent/channel-operator";
import { loadMonoAgentConfig, type MonoAgentConfig } from "@mono-agent/config";
import type { ConversationHarnessRuntimeOptionsInput } from "@mono-agent/conversation";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import { browserTurnOperator, computerEntryArmed, computerExposure, takeAgentEntry, type AgentEntryVerify } from "../channels/browser-intent.js";
import { createAgentEntryRuntimeExtension } from "../request-tools/agent-entry.js";
import { BrowserCliSession, type BrowserCliOptions } from "../request-tools/browser-cli.js";
import { locateBundledAgentBrowser } from "../request-tools/bundled-agent-browser.js";
import { BUNDLED_AGENT_BROWSER_VERSION, type BundledAgentBrowserPin } from "../service/managed-runtime/agent-browser-placement.js";
import { SHARED_BROWSER_MCP_SERVER_NAME } from "../request-tools/shared-browser.js";
import { createComputerUseRuntimeExtension } from "../request-tools/computer-use.js";
import { trustedTestScratch } from "./trusted-test-scratch.js";

// Fictional agent, thread and driver; nothing here starts a desktop or browser.
let dir: string;
let config: MonoAgentConfig;
beforeEach(async () => {
  dir = trustedTestScratch("agent-entry-");
  const command = join(dir, "cua-driver");
  await writeFile(command, `#!${process.execPath}\nprocess.exit(0);\n`);
  await chmod(command, 0o755);
  const jsonPath = join(dir, "config.json");
  await writeFile(jsonPath, JSON.stringify({ runtime: { model: "openai:gpt-5.5" }, context: { identityPath: "IDENTITY.md" },
    tools: { allowedTools: ["*"], computerUse: { backend: "cua-driver", command } } }));
  config = await loadMonoAgentConfig({ cwd: dir, jsonPath });
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const scope: AgentEntryScope = { version: 1, computer: true, browser: "isolated", sourceId: "agent-one", instance: "instance-one",
  entryId: "E".repeat(43), threadId: "thread1abcdef", turnId: "turn-1", userMessageId: "message-1" };
const metadataFor = (extra: Record<string, unknown> = {}) => ({ source: "web", web: { threadId: scope.threadId, turnId: scope.turnId,
  userMessageId: scope.userMessageId, ownerText: "Tidy the example notes", agentEntry: { schema: 1, browser: "isolated", computer: true }, ...extra } });
const input = (metadata: Record<string, unknown>, extra: Record<string, unknown> = {}): ConversationHarnessRuntimeOptionsInput => ({
  request: { conversationId: `web:${scope.threadId}`, userMessage: "Tidy the example notes", abortSignal: new AbortController().signal, metadata, ...extra },
  runId: "run", context: {} as never,
} as never);
const operator = (verify: AgentEntryVerify, configured = true) => browserTurnOperator(scope.sourceId, async () => {}, { configured }, { verify });

describe("agent entry arming", () => {
  it("claims once with the exact scope, takes once for the exact metadata object, and never wraps a guard of its own", async () => {
    const verify = vi.fn<AgentEntryVerify>(async () => {});
    const metadata = metadataFor();
    let inner: unknown;
    await operator(verify).runWeb!(metadata, () => operator(verify).arm!(scope, metadata, async () => {
      // A rebuilt object carrying the same hint gets nothing.
      expect(takeAgentEntry({ ...metadata }, scope.sourceId, `web:${scope.threadId}`)).toBeUndefined();
      expect(computerEntryArmed(metadata)).toBe(true);
      // The web marker stays: desktop exposure is still withheld for the turn.
      expect(computerExposure({ source: "tui" })).toBe("withheld");
      inner = takeAgentEntry(metadata, scope.sourceId, `web:${scope.threadId}`);
      expect(takeAgentEntry(metadata, scope.sourceId, `web:${scope.threadId}`)).toBeUndefined();
      return "done";
    }, () => undefined));
    expect(verify).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledWith(scope, { phase: "claim" });
    expect(inner).toMatchObject({ scope, offered: new Set(["browser", "computer"]) });
    expect(computerEntryArmed(metadata)).toBe(false);
  });

  it("refuses a duplicate or foreign envelope before the request runs", async () => {
    const metadata = metadataFor();
    const respond = vi.fn(async () => "ran");
    const op = operator(async () => {});
    await expect(op.arm!({ ...scope, sourceId: "other" }, metadata, respond, () => undefined)).rejects.toMatchObject({ code: "browser_binding_failed" });
    await op.arm!(scope, metadata, async () => {
      await expect(op.arm!(scope, metadata, respond, () => undefined)).rejects.toMatchObject({ code: "browser_binding_failed" });
      return "outer";
    }, () => undefined);
    expect(respond).not.toHaveBeenCalled();
  });

  it("runs an unconfirmed or unconfigured neutral request without the capability and says why", async () => {
    const metadata = metadataFor();
    const unavailable: string[] = [];
    const op = browserTurnOperator(scope.sourceId, async () => {}, { configured: false }, { verify: async () => { throw new Error("fictional"); }, onUnavailable: reason => unavailable.push(reason) });
    const extension = createAgentEntryRuntimeExtension({ sourceId: scope.sourceId, config, policy: config.tools });
    const result = await op.arm!(scope, metadata, async () => await extension(input(metadata)), () => undefined);
    expect(result).toEqual({ runtimeOptions: { hostCapabilities: {
      "computer-use": { available: false, reason: "desktop_control_not_configured" },
      Browser: { available: false, reason: "agent_entry_unavailable" },
    } } });
    expect(unavailable).toEqual(["agent_entry_unavailable"]);
  });

  it.each([
    ["a continuation", { continuation: { kind: "fictional" } }, undefined],
    ["a policy replacement", {}, { toolPolicyOverride: { allowedTools: [] } }],
  ])("declares nothing for %s", async (_label, extra, overlay) => {
    const metadata = metadataFor();
    const extension = createAgentEntryRuntimeExtension({ sourceId: scope.sourceId, config, policy: config.tools });
    const result = await operator(async () => {}).arm!(scope, metadata, async () => await extension(input(metadata, extra), overlay as never), () => undefined);
    expect(result.runtimeOptions).not.toHaveProperty("mcpServers");
    expect(result.runtimeOptions).not.toHaveProperty("lazyBuiltinComputerUse");
    expect(result.runtimeOptions?.hostCapabilities).toEqual({ "computer-use": { available: false, reason: "agent_entry_unavailable" }, Browser: { available: false, reason: "agent_entry_unavailable" } });
  });

  it("declares the lazy desktop binding and isolated Browser without starting either, and keeps the unselected fact off", async () => {
    const metadata = metadataFor();
    const steps: string[] = [];
    const extension = createAgentEntryRuntimeExtension({ sourceId: scope.sourceId, config, policy: config.tools, workspace: dir });
    const exposure = createComputerUseRuntimeExtension({ config });
    const result = await operator(async (_scope, step) => { steps.push(step.phase); }).arm!(scope, metadata, async () => {
      expect(exposure(input(metadata))).toEqual({});
      return await extension(input(metadata));
    }, () => undefined);
    try {
      expect(steps).toEqual(["claim"]);
      expect(Object.keys(result.runtimeOptions!.mcpServers as object)).toEqual(["mono-agent-shared-browser"]);
      expect(result.runtimeOptions!.lazyBuiltinComputerUse).toEqual({ kind: "lazy-mcp-binding" });
      // The binding is inert: no command, path or spec travels with it.
      expect(JSON.stringify(result.runtimeOptions!.lazyBuiltinComputerUse)).not.toContain("cua-driver");
      expect(result.runtimeOptions!.hostCapabilities).toEqual({
        "computer-use": { available: true, reason: "starts_on_first_use" },
        Browser: { available: true, reason: "starts_on_first_use" },
      });
    } finally { await result.cleanup?.(); }
  });

  it("honours a static deny for the desktop pair and a policy without Browser", async () => {
    const metadata = metadataFor();
    const extension = createAgentEntryRuntimeExtension({ sourceId: scope.sourceId, config,
      policy: { allowedTools: ["Bash"], disallowedTools: ["mcp__computer-use__*"] } });
    const result = await operator(async () => {}).arm!(scope, metadata, async () => await extension(input(metadata)), () => undefined);
    expect(result.runtimeOptions).toEqual({ hostCapabilities: {
      "computer-use": { available: false, reason: "tool_policy" },
      Browser: { available: false, reason: "tool_policy" },
    } });
  });

  it("starts each capability once, gates every action and treats a refused step as final", async () => {
    const metadata = metadataFor();
    const steps: string[] = [];
    let refuse = "";
    let entered = 0;
    await operator(async (_scope, step) => {
      const name = "capability" in step ? `${step.phase}:${step.capability}` : step.phase;
      steps.push(name);
      if (name === refuse) throw new Error("fictional refusal");
    }).arm!(scope, metadata, async () => {
      const handle = takeAgentEntry(metadata, scope.sourceId, `web:${scope.threadId}`);
      if (!handle || !("enter" in handle)) throw new Error("expected a handle");
      const signal = new AbortController().signal;
      await expect(handle.gate("computer", signal)).rejects.toMatchObject({ code: "agent_entry_ended" });
      await handle.enter("computer", signal);
      await handle.bind("computer", signal);
      // A second activation (a retry attempt) is refused and leaves the running one alone.
      await expect(handle.enter("computer", signal)).rejects.toMatchObject({ code: "agent_entry_ended" });
      await handle.gate("computer", signal);
      refuse = "use:computer";
      await expect(handle.gate("computer", signal)).rejects.toMatchObject({ code: "agent_entry_ended" });
      await expect(handle.enter("computer", signal)).rejects.toMatchObject({ code: "agent_entry_ended" });
      await expect(handle.gate("computer", signal)).rejects.toMatchObject({ code: "agent_entry_ended" });
      // Concurrent first calls start the browser once.
      const both = await Promise.allSettled([handle.enter("browser", signal), handle.enter("browser", signal)]);
      expect(both.map(item => item.status)).toEqual(["fulfilled", "rejected"]);
      handle.abandon("browser");
      handle.abandon("browser");
      return "done";
    }, () => { entered += 1; });
    expect(entered).toBe(2);
    // A refused gate ends the capability and tells the console, once.
    expect(steps).toEqual(["claim", "activate:computer", "bind:computer", "use:computer", "use:computer", "abandon:computer", "activate:browser", "abandon:browser"]);
  });

  it.each([
    ["a wake or trigger", { trigger: { kind: "wake" } }, {}],
    ["a cron run", {}, { cron: { jobId: "fictional" } }],
    ["a webhook run", {}, { webhook: { name: "fictional" } }],
    ["another message of the thread", { userMessageId: "message-other" }, {}],
  ])("gives %s nothing, even armed on its own metadata", async (_label, web, top) => {
    const metadata = { ...metadataFor(web), ...top };
    const verify = vi.fn<AgentEntryVerify>(async () => {});
    await operator(verify).arm!(scope, metadata, async () => {
      expect(takeAgentEntry(metadata, scope.sourceId, `web:${scope.threadId}`)).toBeUndefined();
      expect(computerEntryArmed({ ...metadata })).toBe(false);
      return "done";
    }, () => undefined);
    expect(verify.mock.calls.map(([, step]) => step.phase)).toEqual(["claim"]);
  });

  it.each([
    ["the acknowledgement of an accepted bind is lost", "lost"],
    ["the attempt is cancelled after the console accepted bind", "abort"],
  ])("ends access and tells the console when %s, with no retry", async (_label, mode) => {
    const metadata = metadataFor();
    const steps: string[] = [];
    const controller = new AbortController();
    await operator(async (_scope, step) => {
      const name = "capability" in step ? `${step.phase}:${step.capability}` : step.phase;
      steps.push(name);
      if (name === "bind:computer") {
        if (mode === "lost") throw new Error("fictional socket hang up");
        controller.abort(new Error("fictional cancel"));
      }
    }).arm!(scope, metadata, async () => {
      const handle = takeAgentEntry(metadata, scope.sourceId, `web:${scope.threadId}`);
      if (!handle || !("enter" in handle)) throw new Error("expected a handle");
      await handle.enter("computer", controller.signal);
      await expect(handle.bind("computer", controller.signal)).rejects.toThrow(mode === "lost" ? /not available for the rest/u : /fictional cancel/u);
      await expect(handle.gate("computer", new AbortController().signal)).rejects.toMatchObject({ code: "agent_entry_ended" });
      await expect(handle.enter("computer", new AbortController().signal)).rejects.toMatchObject({ code: "agent_entry_ended" });
      return "done";
    }, () => undefined);
    expect(steps).toEqual(["claim", "activate:computer", "bind:computer", "abandon:computer"]);
  });
});

describe("the agent-started Browser's command", () => {
  // The copy installed with Mono Agent is an inert synthetic file; no session
  // is ever created and every version check is observed, never run.
  const NAME = "@agent-browser/cli-darwin-arm64";
  const BYTES = Buffer.from("#!/bin/sh\n# Fictional agent-browser stand-in. Never executed.\nexit 97\n");
  const pin: BundledAgentBrowserPin = { target: "darwin-arm64", platform: "darwin", arch: "arm64", packageName: NAME,
    version: BUNDLED_AGENT_BROWSER_VERSION, size: BYTES.length, sha256: createHash("sha256").update(BYTES).digest("hex") };

  async function ownCopy(steps: string[]) {
    const app = join(dir, "npm-global", "lib", "node_modules", "@mono-agent", "app");
    const cli = join(app, "node_modules", "@agent-browser", "cli-darwin-arm64");
    await mkdir(join(cli, "bin"), { recursive: true, mode: 0o755 });
    await writeFile(join(app, "package.json"), JSON.stringify({ name: "@mono-agent/app", version: "0.0.0-fixture", optionalDependencies: { [NAME]: pin.version } }), { mode: 0o644 });
    await writeFile(join(cli, "package.json"), JSON.stringify({ name: NAME, version: pin.version, os: ["darwin"], cpu: ["arm64"] }), { mode: 0o644 });
    const bin = join(cli, "bin", "agent-browser");
    await writeFile(bin, BYTES, { mode: 0o755 });
    await chmod(bin, 0o755);
    const emptyBin = join(dir, "empty-bin");
    await mkdir(emptyBin, { mode: 0o755 });
    const bundled = vi.fn(async (signal?: AbortSignal) => {
      steps.push("locate");
      return await locateBundledAgentBrowser({ appRoot: app, host: { platform: "darwin", arch: "arm64" }, pins: [pin], ...(signal === undefined ? {} : { signal }) });
    });
    const browserCli: Partial<BrowserCliOptions> = { bundled, hostEnv: { PATH: emptyBin } };
    return { bin, bundled, browserCli };
  }

  /** Arms one neutral request, declares its Browser, and calls it once. */
  async function callBrowser(steps: string[], options: { readonly browserCommand?: string; readonly browserCli: Partial<BrowserCliOptions>; readonly refuse?: string; readonly call?: boolean; readonly args?: Record<string, unknown> }) {
    const metadata = metadataFor();
    const extension = createAgentEntryRuntimeExtension({ sourceId: scope.sourceId, config, policy: config.tools, workspace: dir,
      ...(options.browserCommand === undefined ? {} : { browserCommand: options.browserCommand }), browserCli: options.browserCli });
    return await operator(async (_scope, step) => {
      const name = "capability" in step ? `${step.phase}:${step.capability}` : step.phase;
      steps.push(name);
      if (name === options.refuse) throw new Error("fictional refusal");
    }).arm!(scope, metadata, async () => {
      const bound = await extension(input(metadata));
      try {
        if (options.call === false) return undefined;
        const spec = (bound.runtimeOptions?.mcpServers as Record<string, { url: string }>)[SHARED_BROWSER_MCP_SERVER_NAME]!;
        const client = new Client({ name: "agent-entry-test", version: "1" });
        try {
          await client.connect(new StreamableHTTPClientTransport(new URL(spec.url)) as never);
          const result = await client.callTool({ name: "Browser", arguments: options.args ?? { action: "snapshot", browser: "isolated" } });
          return JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as unknown;
        } finally { await client.close(); }
      } finally { await bound.cleanup?.(); }
    }, () => undefined);
  }

  let create: MockInstance<typeof BrowserCliSession.create>;
  beforeEach(() => {
    create = vi.spyOn(BrowserCliSession, "create").mockRejectedValue(new Error("No browser session in agent-entry tests."));
  });
  afterEach(() => {
    expect(create).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("serializes Chrome helpers through completion, gates again after a wait and never exports a shell grant", async () => {
    const steps: string[] = [];
    const { browserCli } = await ownCopy(steps);
    vi.spyOn(BrowserCliSession, "checkVersion").mockResolvedValue({ state: "compatible", version: BUNDLED_AGENT_BROWSER_VERSION });
    const metadata = metadataFor({ agentEntry: { schema: 2, browser: "choice" } });
    let stopped = false;
    let release!: () => void;
    const wait = new Promise<Record<string, unknown>>(resolve => { release = () => resolve({ connected: true }); });
    const describe = vi.fn(() => wait);
    const revoke = vi.fn(async () => {});
    const extension = createAgentEntryRuntimeExtension({ sourceId: scope.sourceId, config, workspace: dir, browserCli,
      policy: { allowedTools: ["*"], disallowedTools: ["BrowserHandoff"] },
      createClient: async () => ({ status: "connected", endpoint: "ws://127.0.0.1:1234/example", group: { title: "Example" },
        describe, revoke, handoff: async () => "done" as const }),
    });
    await operator(async (_scope, step) => {
      steps.push(step.phase);
      if (stopped) throw new Error("Stopped");
    }).arm!({ ...scope, version: 2, browser: "choice" }, metadata, async () => {
      const bound = await extension(input(metadata));
      const client = new Client({ name: "agent-entry-test", version: "1" });
      try {
        expect(bound.runtimeOptions).not.toHaveProperty("toolEnvironment");
        const spec = (bound.runtimeOptions?.mcpServers as Record<string, { url: string }>)[SHARED_BROWSER_MCP_SERVER_NAME]!;
        await client.connect(new StreamableHTTPClientTransport(new URL(spec.url)) as never);
        expect((await client.listTools()).tools.map(t => t.name)).toEqual(["Browser", "BrowserStatus"]);
        const status = () => client.callTool({ name: "BrowserStatus", arguments: {} });
        const both = Promise.all([status(), status()]);
        await vi.waitFor(() => expect(describe).toHaveBeenCalledOnce());
        stopped = true;
        release();
        expect((await both).filter(item => item.isError)).toHaveLength(1);
        expect(describe).toHaveBeenCalledOnce();
        expect(revoke).toHaveBeenCalledOnce();
        expect(steps.filter(step => step !== "locate")).toEqual(["claim", "activate", "bind", "use", "use", "abandon"]);
      } finally { await client.close(); await bound.cleanup?.(); }
    }, () => undefined);
  });

  it("declares nothing to resolve: the copy is not even located until a start the console allowed", async () => {
    const steps: string[] = [];
    const { bundled, browserCli } = await ownCopy(steps);
    await callBrowser(steps, { browserCli, call: false });
    expect(bundled).not.toHaveBeenCalled();
    expect(steps).toEqual(["claim"]);
  });

  it("accepts a display-only description on any action and still refuses an invalid step before starting anything", async () => {
    const steps: string[] = [];
    const { browserCli } = await ownCopy(steps);
    vi.spyOn(BrowserCliSession, "checkVersion").mockResolvedValue({ state: "failed" });
    // Through the agent-entry schema and its validation: the start proceeds as without one.
    expect(await callBrowser(steps, { browserCli, args: { action: "snapshot", browser: "isolated", description: "Reading the delivery options" } }))
      .toMatchObject({ error: "browser_unavailable" });
    expect(steps).toContain("activate:browser");
    steps.length = 0;
    expect(await callBrowser(steps, { browserCli, args: { action: "click", browser: "isolated", description: "Choosing express delivery" } }))
      .toMatchObject({ error: "invalid_browser_action" });
    expect(steps).not.toContain("activate:browser");
  });

  it("uses the default selection for an omitted command, only after the console allowed the start", async () => {
    const steps: string[] = [];
    const { bin, browserCli } = await ownCopy(steps);
    const checked: Array<{ command: string; commandSource: BrowserCliOptions["commandSource"]; unchanged: boolean | undefined }> = [];
    vi.spyOn(BrowserCliSession, "checkVersion").mockImplementation(async (cli) => {
      steps.push("version");
      checked.push({ command: cli.command, commandSource: cli.commandSource, unchanged: await cli.unchanged?.() });
      return { state: "failed" };
    });
    expect(await callBrowser(steps, { browserCli })).toMatchObject({ error: "browser_unavailable" });
    expect(checked).toEqual([{ command: realpathSync(bin), commandSource: "default", unchanged: true }]);
    // Located after the console allowed the start, never before, and located
    // again by the probe's own recheck; an unusable CLI ends access.
    expect(steps).toEqual(["claim", "activate:browser", "locate", "version", "locate", "abandon:browser"]);
  });

  it("keeps the console's bind as the last word after a compatible copy", async () => {
    const steps: string[] = [];
    const { browserCli } = await ownCopy(steps);
    vi.spyOn(BrowserCliSession, "checkVersion").mockImplementation(async () => { steps.push("version"); return { state: "compatible", version: BUNDLED_AGENT_BROWSER_VERSION }; });
    expect(await callBrowser(steps, { browserCli, refuse: "bind:browser" })).toMatchObject({ error: "browser_access_ended" });
    expect(steps).toEqual(["claim", "activate:browser", "locate", "version", "locate", "bind:browser", "abandon:browser"]);
  });

  it.each([["agent-browser"], ["/opt/example/bin/agent-browser"]])("keeps a configured %s exclusive: no copy, no version check", async (browserCommand) => {
    const steps: string[] = [];
    const { bundled, browserCli } = await ownCopy(steps);
    const version = vi.spyOn(BrowserCliSession, "checkVersion");
    expect(await callBrowser(steps, { browserCommand, browserCli })).toMatchObject({ error: "browser_unavailable" });
    expect(bundled).not.toHaveBeenCalled();
    expect(version).not.toHaveBeenCalled();
    expect(steps).toEqual(["claim", "activate:browser", "abandon:browser"]);
  });

  it("never starts when the console refuses, so nothing is located", async () => {
    const steps: string[] = [];
    const { bundled, browserCli } = await ownCopy(steps);
    const version = vi.spyOn(BrowserCliSession, "checkVersion");
    expect(await callBrowser(steps, { browserCli, refuse: "activate:browser" })).toMatchObject({ error: "browser_access_ended" });
    expect(bundled).not.toHaveBeenCalled();
    expect(version).not.toHaveBeenCalled();
    expect(steps).toEqual(["claim", "activate:browser", "abandon:browser"]);
  });
});
