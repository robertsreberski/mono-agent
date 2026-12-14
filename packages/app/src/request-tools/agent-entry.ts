import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { MonoAgentConfig } from "@mono-agent/config";
import type { ConversationHarnessRuntimeOptionsExtension, ConversationHarnessRuntimeOptionsInput, ToolPolicyInput } from "@mono-agent/conversation";
import { createLazyMcpBinding } from "@mono-agent/turn/host";
import { createWebSharedBrowserClient, type WebSharedBrowserConnection } from "@mono-agent/web";
import { mergeSandboxPolicies, networkPolicyAllowsUrl } from "@mono-agent/turn/host/sandbox";
import type { SandboxEngine, SandboxPolicy } from "@mono-agent/turn/host/types";
import * as z from "zod/v4";

import { AgentEntryEnded, takeAgentEntry, type AgentEntryCapability, type AgentEntryHandle } from "../channels/browser-intent.js";
import { COMPUTER_USE_SERVER_NAME, computerUseServerSpec } from "../host/computer-use.js";
import { createRequestScopedMcpRuntimeExtension } from "../mcp/request-scoped-mcp.js";
import { BROWSER_INPUT_SCHEMA, validateBrowserInput, type BrowserInput, type BrowserKind } from "./browser-actions.js";
import { browserCommandSelection, resolveBrowserCommand } from "./browser-command.js";
import { BrowserCliSession, type BrowserCliOptions } from "./browser-cli.js";
import { createBrowserTool } from "./browser-tool.js";
import { BROWSER_DESCRIPTIONS, BROWSER_SCHEMAS, chromeHelper, isBrowserToolOffered, isSharedBrowserToolAllowed, SHARED_BROWSER_MCP_SERVER_NAME } from "./shared-browser.js";

type Policy = Pick<ToolPolicyInput, "allowedTools" | "disallowedTools">;

/** Legacy entry and restricted sandboxes never default to shared Chrome. */
export const AGENT_BROWSER_INPUT_SCHEMA = BROWSER_INPUT_SCHEMA.extend({ browser: z.literal("isolated") }).strict();
const DESCRIPTION = "Use Browser whenever it helps complete the requested task without asking first. Respect instructions and action approvals. "
  + "Pick one offered mode for this response and specify it every time. Never switch or replay on failure. Snapshot and act on fresh refs. "
  + "Never request, enter or capture passwords or one-time codes. Hand off sign-in and human verification.";

/** Facts the turn shows the model: what may start on first use, or why not. */
type Fact = { readonly available: boolean; readonly reason: string };
const DESKTOP_DENIALS = ["*", `mcp__${COMPUTER_USE_SERVER_NAME}__*`, `mcp__${COMPUTER_USE_SERVER_NAME}__describe`, `mcp__${COMPUTER_USE_SERVER_NAME}__call`];

/**
 * Agent-started access for one armed web owner request. Nothing starts here:
 * the Browser and the built-in desktop server are declared, and the
 * first call asks the owning console, then prepares, then confirms before
 * acting. Only the typed driver can receive a Chrome grant; never the shell.
 */
export function createAgentEntryRuntimeExtension(options: {
  readonly sourceId: string;
  readonly config: MonoAgentConfig;
  readonly env?: NodeJS.ProcessEnv;
  readonly policy: Policy;
  readonly sandboxPolicy?: SandboxPolicy;
  readonly sandboxEngine?: SandboxEngine;
  /**
   * `tools.web.fetch.browserCommand` exactly as authored. Omitted: the default
   * selection, resolved only once the console allowed the start.
   */
  readonly browserCommand?: string;
  readonly workspace?: string;
  /** Test seam: the Browser tool's process options. */
  readonly browserCli?: Partial<BrowserCliOptions>;
  readonly createClient?: typeof createWebSharedBrowserClient;
  readonly onUnavailable?: (reason: string) => void;
}): (input: ConversationHarnessRuntimeOptionsInput, overlay?: ConversationHarnessRuntimeOptionsExtension) => Promise<ConversationHarnessRuntimeOptionsExtension> {
  return async (input, overlay) => {
    const { request } = input;
    const taken = takeAgentEntry(request.metadata, options.sourceId, request.conversationId);
    if (taken === undefined) return {};
    const facts: Record<string, Fact> = {};
    const factFor = (capability: AgentEntryCapability, fact: Fact) => { facts[capability === "computer" ? COMPUTER_USE_SERVER_NAME : "Browser"] = fact; };
    for (const [capability, reason] of taken.unavailable) factFor(capability, { available: false, reason });
    // A policy replacement, continuation or aborted request gets no request servers.
    if (!("scope" in taken) || request.continuation || overlay?.toolPolicyOverride !== undefined || request.abortSignal.aborted) {
      if ("scope" in taken) for (const capability of taken.offered) factFor(capability, { available: false, reason: "agent_entry_unavailable" });
      return Object.keys(facts).length === 0 ? {} : { runtimeOptions: { hostCapabilities: facts } };
    }
    const handle = taken;
    const runtime = overlay?.runtimeOptions;
    const denied = [...(options.policy.disallowedTools ?? []), ...((runtime?.disallowedTools as readonly string[] | undefined) ?? [])];
    const runtimeOptions: Record<string, unknown> = {};
    const cleanups: Array<() => Promise<void>> = [];

    if (handle.offered.has("computer")) {
      const spec = options.config.tools.computerUse === undefined ? undefined : computerUseServerSpec(options.config, undefined, options.env);
      if (spec === undefined) factFor("computer", { available: false, reason: "desktop_control_not_configured" });
      else if (DESKTOP_DENIALS.some(name => denied.includes(name))) factFor("computer", { available: false, reason: "tool_policy" });
      else {
        runtimeOptions.lazyBuiltinComputerUse = computerBinding(handle, () => computerUseServerSpec(options.config, undefined, options.env));
        factFor("computer", { available: true, reason: "starts_on_first_use" });
      }
    }

    if (handle.offered.has("browser")) {
      const policy = { ...options.policy, disallowedTools: denied };
      const sandboxPolicy = mergeSandboxPolicies(options.sandboxPolicy, runtime?.sandboxPolicy as SandboxPolicy | undefined);
      const sandboxEngine = (runtime?.sandboxEngine as SandboxEngine | undefined) ?? options.sandboxEngine;
      const isolated = sandboxPolicy?.mode !== "native" || !["none", "localhost"].includes(sandboxPolicy.network.mode);
      const chrome = handle.scope.version === 2 && networkPolicyAllowsUrl(sandboxPolicy, "http://127.0.0.1/");
      const reason = !isBrowserToolOffered(policy) ? "tool_policy" : process.platform === "win32" ? "unsupported_platform"
        : (sandboxPolicy?.mode === "native" && !sandboxEngine) || (!isolated && !chrome) ? "sandbox" : undefined;
      if (reason !== undefined) factFor("browser", { available: false, reason });
      else {
        const browser = lazyBrowser(input, handle, { ...options, policy, sandboxPolicy, sandboxEngine, isolated, chrome });
        try {
          const bound = await browser.extension(input);
          if (!(bound.runtimeOptions?.mcpServers as Record<string, unknown> | undefined)?.[SHARED_BROWSER_MCP_SERVER_NAME]) {
            await bound.cleanup?.();
            factFor("browser", { available: false, reason: "browser_tools_unavailable" });
          } else {
            runtimeOptions.mcpServers = bound.runtimeOptions?.mcpServers;
            cleanups.push(async () => { try { await bound.cleanup?.(); } finally { await browser.close(); } });
            factFor("browser", { available: true, reason: "starts_on_first_use" });
            for (const helper of browser.helpers) facts[helper] = { available: true, reason: "starts_on_first_use" };
          }
        } catch {
          await browser.close();
          factFor("browser", { available: false, reason: "browser_tools_unavailable" });
        }
      }
    }
    if (Object.keys(facts).length > 0) runtimeOptions.hostCapabilities = facts;
    return {
      runtimeOptions,
      cleanup: async () => { await Promise.allSettled(cleanups.map(async close => close())); },
    };
  };

  /**
   * One driver per request: the first call activates, starts and binds; every
   * call then passes the gate. A second start (a retry attempt or a later run)
   * is refused, and the driver closing ends access for the rest of the response.
   */
  function computerBinding(handle: AgentEntryHandle, resolveSpec: () => { readonly command: string; readonly args: readonly ["mcp"] } | undefined) {
    let state: "idle" | "entered" | "bound" | "ended" = "idle";
    return createLazyMcpBinding({
      async enter(signal) {
        if (state !== "idle") throw new AgentEntryEnded("computer");
        state = "entered";
        await handle.enter("computer", signal);
        const spec = resolveSpec();
        if (spec === undefined) throw new Error("The desktop driver was not found.");
        return { command: spec.command, args: [...spec.args] };
      },
      async confirm(signal) {
        if (state !== "entered") throw new AgentEntryEnded("computer");
        await handle.bind("computer", signal);
        state = "bound";
      },
      async gate(signal) {
        if (state !== "bound") throw new AgentEntryEnded("computer");
        await handle.gate("computer", signal);
      },
      abandon: () => { state = "ended"; handle.abandon("computer"); },
    });
  }
}

/** One mode and a single serial gate → action queue, including Chrome helpers. */
function lazyBrowser(input: ConversationHarnessRuntimeOptionsInput, handle: AgentEntryHandle, options: {
  readonly chrome: boolean; readonly isolated: boolean; readonly policy: Policy; readonly createClient?: typeof createWebSharedBrowserClient;
  readonly sandboxPolicy?: SandboxPolicy | undefined; readonly sandboxEngine?: SandboxEngine | undefined; readonly browserCommand?: string | undefined;
  readonly workspace?: string | undefined; readonly browserCli?: Partial<BrowserCliOptions> | undefined; readonly onUnavailable?: ((reason: string) => void) | undefined;
}) {
  const { request } = input;
  let tool: ReturnType<typeof createBrowserTool> | undefined;
  const helpers = (["BrowserStatus", "BrowserHandoff"] as const).filter(name => options.chrome && isSharedBrowserToolAllowed(name, options.policy));
  let connected: Extract<WebSharedBrowserConnection, { status: "connected" }> | undefined;
  let mode: BrowserKind | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  let ended = false;
  const text = (value: unknown) => ({ isError: true as const, content: [{ type: "text" as const, text: JSON.stringify(value) }] });
  const close = async () => {
    ended = true;
    const current = tool, grant = connected;
    connected = undefined;
    tool = undefined;
    try { await grant?.revoke(); } finally { await current?.close(); }
  };

  const start = async (choice: BrowserKind, signal: AbortSignal) => {
    try {
      await handle.enter("browser", signal, handle.scope.version === 2 ? choice : undefined);
      const cli = await resolveBrowserCommand({
        ...browserCommandSelection(options.browserCommand), workspace: options.workspace ?? process.cwd(), ...options.browserCli,
        ...(options.sandboxPolicy === undefined ? {} : { sandboxPolicy: options.sandboxPolicy }),
        ...(options.sandboxEngine === undefined ? {} : { sandboxEngine: options.sandboxEngine }),
      }, signal);
      if (!cli || (await BrowserCliSession.checkVersion(cli, AbortSignal.any([signal, AbortSignal.timeout(5_000)]))).state !== "compatible") {
        throw new Error("browser_cli_unavailable");
      }
      if (choice === "shared") {
        const entry = handle.scope;
        if (entry.version !== 2 || ended || signal.aborted) throw new AgentEntryEnded("browser");
        const result = await (options.createClient ?? createWebSharedBrowserClient)({
          sourceId: entry.sourceId, threadId: entry.threadId, turnId: entry.turnId, entry, client: "tool",
        });
        if (result.status !== "connected") throw new Error("browser_unavailable");
        connected = result;
        if (!networkPolicyAllowsUrl(options.sandboxPolicy, result.endpoint.replace(/^ws:/u, "http:"))) throw new Error("sandbox");
      }
      if (!await cli.unchanged?.() || ended || signal.aborted) throw new AgentEntryEnded("browser");
      tool = createBrowserTool({ mode: choice, shared: connected, turnSignal: request.abortSignal, cli });
      await handle.bind("browser", signal);
    } catch (error) {
      try { options.onUnavailable?.("browser_unavailable"); } catch { /* diagnostics only */ }
      throw error;
    }
  };

  const invoke = async (name: "Browser" | typeof helpers[number], args: Record<string, unknown>, extra: unknown) => {
    const callSignal = (extra as { signal?: AbortSignal } | undefined)?.signal;
    const signal = callSignal ? AbortSignal.any([request.abortSignal, callSignal]) : request.abortSignal;
    const expired = () => text({ error: "browser_access_ended", message: new AgentEntryEnded("browser").message });
    if (ended || signal.aborted) return expired();
    const choice = name === "Browser" ? (args.browser as BrowserKind) : "shared";
    if (mode && mode !== choice) return text({ error: "browser_mode_mismatch" });
    if (name === "Browser") {
      try { validateBrowserInput(args as BrowserInput); } catch { return text({ error: "invalid_browser_action" }); }
    }
    try {
      if (!mode) {
        mode = choice;
        await start(choice, signal);
      }
      await handle.gate("browser", signal);
      if (ended || signal.aborted || !tool) return expired();
      const result = name === "Browser" ? await tool.call(args as BrowserInput, signal)
        : await chromeHelper(connected!, name, args, extra, request.abortSignal);
      return ended || signal.aborted ? expired() : result;
    } catch (error) {
      handle.abandon("browser");
      await close().catch(() => undefined);
      return error instanceof AgentEntryEnded ? expired() : text({ error: "browser_unavailable", message: "Browser unavailable for the rest of this response." });
    }
  };

  const extension = createRequestScopedMcpRuntimeExtension({
    serverName: SHARED_BROWSER_MCP_SERVER_NAME,
    startingMessage: "Browser tools are starting",
    privateCapability: true,
    createServer: () => {
      const server = new McpServer({ name: SHARED_BROWSER_MCP_SERVER_NAME, version: "1.0.0" });
      const schema = !options.chrome ? AGENT_BROWSER_INPUT_SCHEMA : BROWSER_INPUT_SCHEMA.extend({
        browser: options.isolated ? z.enum(["shared", "isolated"]) : z.literal("shared"),
      }).strict();
      const description = DESCRIPTION + (options.chrome
        ? " Choose shared for signed-in work or a requested shared tab, only in this chat’s group. Use tab_new for new pages. Select shared pages deliberately."
        : "") + (options.isolated ? " Use isolated for other browsing (no Chrome logins)." : "");
      for (const name of ["Browser" as const, ...helpers]) {
        server.registerTool(name, name === "Browser" ? { description, inputSchema: schema } : {
          description: `Starts shared Chrome on first use and locks this response to Chrome. ${BROWSER_DESCRIPTIONS[name]}`,
          inputSchema: BROWSER_SCHEMAS[name],
        }, async (args: Record<string, unknown>, extra: unknown) => {
          const next = queue.then(() => invoke(name, args, extra));
          queue = next.catch(() => undefined);
          return await next as never;
        });
      }
      return server;
    },
  });
  return { extension, close, helpers };
}
