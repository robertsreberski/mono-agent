import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { MonoAgentConfig } from "@mono-agent/config";
import type { ConversationHarnessRuntimeOptionsExtension, ConversationHarnessRuntimeOptionsInput, ToolPolicyInput } from "@mono-agent/conversation";
import { createLazyMcpBinding } from "@mono-agent/turn/host";
import { mergeSandboxPolicies } from "@mono-agent/turn/host/sandbox";
import type { SandboxEngine, SandboxPolicy } from "@mono-agent/turn/host/types";
import * as z from "zod/v4";

import { AgentEntryEnded, takeAgentEntry, type AgentEntryCapability, type AgentEntryHandle } from "../channels/browser-intent.js";
import { COMPUTER_USE_SERVER_NAME, computerUseServerSpec } from "../host/computer-use.js";
import { createRequestScopedMcpRuntimeExtension } from "../mcp/request-scoped-mcp.js";
import { BROWSER_INPUT_SCHEMA, type BrowserInput } from "./browser-actions.js";
import { browserCommandSelection, resolveBrowserCommand } from "./browser-command.js";
import { BrowserCliSession, type BrowserCliOptions } from "./browser-cli.js";
import { createBrowserTool } from "./browser-tool.js";
import { isBrowserToolOffered, SHARED_BROWSER_MCP_SERVER_NAME } from "./shared-browser.js";

type Policy = Pick<ToolPolicyInput, "allowedTools" | "disallowedTools">;

/**
 * The agent-started Browser: the isolated browser only. `browser` is required
 * and can only be `isolated`, so a shared (logged-in Chrome) call fails at
 * schema validation, before anything starts. There is no default to inherit.
 */
export const AGENT_BROWSER_INPUT_SCHEMA = BROWSER_INPUT_SCHEMA.extend({
  browser: z.literal("isolated").describe("Always isolated: a fresh browser on the agent's computer, without the user's logins."),
}).strict();

const AGENT_BROWSER_DESCRIPTION = "Use an isolated browser for this response: a fresh browser on the agent's computer, without the user's logins or Chrome. "
  + "Off until you need it: the first call starts it and the user sees that you started it and can stop it. Only start it when the task needs a browser. "
  + "Snapshot, act on the refs, then snapshot again. Never enter passwords or one-time codes; ask the user.";

/** Facts the turn shows the model: what may start on first use, or why not. */
type Fact = { readonly available: boolean; readonly reason: string };
const DESKTOP_DENIALS = ["*", `mcp__${COMPUTER_USE_SERVER_NAME}__*`, `mcp__${COMPUTER_USE_SERVER_NAME}__describe`, `mcp__${COMPUTER_USE_SERVER_NAME}__call`];

/**
 * Agent-started access for one armed web owner request. Nothing starts here:
 * the isolated Browser and the built-in desktop server are declared, and the
 * first call asks the owning console, then prepares, then confirms before
 * acting. No Chrome grant, tab, shared mode or shell environment is involved.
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
      const reason = !isBrowserToolOffered(policy) ? "tool_policy" : process.platform === "win32" ? "unsupported_platform"
        : sandboxPolicy?.mode === "native" && (!sandboxEngine || ["none", "localhost"].includes(sandboxPolicy.network.mode)) ? "sandbox" : undefined;
      if (reason !== undefined) factFor("browser", { available: false, reason });
      else {
        const browser = isolatedBrowser(input, handle, { ...options, sandboxPolicy, sandboxEngine });
        try {
          const bound = await browser.extension(input);
          if (!(bound.runtimeOptions?.mcpServers as Record<string, unknown> | undefined)?.[SHARED_BROWSER_MCP_SERVER_NAME]) {
            await bound.cleanup?.();
            factFor("browser", { available: false, reason: "browser_tools_unavailable" });
          } else {
            runtimeOptions.mcpServers = bound.runtimeOptions?.mcpServers;
            cleanups.push(async () => { try { await bound.cleanup?.(); } finally { await browser.close(); } });
            factFor("browser", { available: true, reason: "starts_on_first_use" });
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

/**
 * The request's isolated Browser: declared now, started on first call. A
 * failed action is an ordinary tool error; only availability failures (the
 * console refused, the CLI is missing or incompatible) end access.
 */
function isolatedBrowser(input: ConversationHarnessRuntimeOptionsInput, handle: AgentEntryHandle, options: {
  readonly sandboxPolicy?: SandboxPolicy | undefined; readonly sandboxEngine?: SandboxEngine | undefined; readonly browserCommand?: string | undefined;
  readonly workspace?: string | undefined; readonly browserCli?: Partial<BrowserCliOptions> | undefined; readonly onUnavailable?: ((reason: string) => void) | undefined;
}) {
  const { request } = input;
  let tool: ReturnType<typeof createBrowserTool> | undefined;
  /** The one start; concurrent first calls share it. */
  let started: Promise<void> | undefined;
  let ended = false;
  const text = (value: unknown) => ({ isError: true as const, content: [{ type: "text" as const, text: JSON.stringify(value) }] });
  const close = async () => { ended = true; const current = tool; tool = undefined; await current?.close(); };

  const start = async (signal: AbortSignal) => {
    try {
      await handle.enter("browser", signal);
      const cli = await resolveBrowserCommand({
        ...browserCommandSelection(options.browserCommand), workspace: options.workspace ?? process.cwd(), ...options.browserCli,
        ...(options.sandboxPolicy === undefined ? {} : { sandboxPolicy: options.sandboxPolicy }),
        ...(options.sandboxEngine === undefined ? {} : { sandboxEngine: options.sandboxEngine }),
      }, signal);
      if (!cli || (await BrowserCliSession.checkVersion(cli, AbortSignal.any([signal, AbortSignal.timeout(5_000)]))).state !== "compatible") {
        throw new Error("browser_cli_unavailable");
      }
      tool = createBrowserTool({ mode: "isolated", shared: undefined, turnSignal: request.abortSignal, cli });
      await handle.bind("browser", signal);
    } catch (error) {
      handle.abandon("browser");
      await close();
      try { options.onUnavailable?.(error instanceof Error ? error.message : "browser_unavailable"); } catch { /* diagnostics only */ }
      throw error;
    }
  };

  const extension = createRequestScopedMcpRuntimeExtension({
    serverName: SHARED_BROWSER_MCP_SERVER_NAME,
    startingMessage: "Browser tools are starting",
    privateCapability: true,
    createServer: () => {
      const server = new McpServer({ name: SHARED_BROWSER_MCP_SERVER_NAME, version: "1.0.0" });
      server.registerTool("Browser", { description: AGENT_BROWSER_DESCRIPTION, inputSchema: AGENT_BROWSER_INPUT_SCHEMA },
        async (args: Record<string, unknown>, extra: unknown) => {
          const signal = AbortSignal.any([request.abortSignal, ...((extra as { signal?: AbortSignal } | undefined)?.signal ? [(extra as { signal: AbortSignal }).signal] : [])]);
          if (ended || signal.aborted) return text({ error: "browser_access_ended" }) as never;
          let starting = false;
          try {
            // The first call starts and confirms access; every call, that one
            // included, then passes the gate before acting.
            if (started === undefined) started = start(signal);
            starting = true;
            await started;
            starting = false;
            await handle.gate("browser", signal);
          } catch (error) {
            // Not an ordinary page error: access itself is refused, stopped,
            // lost or cancelled. Final for this response; it never restarts.
            handle.abandon("browser");
            await close();
            return text(starting && !(error instanceof AgentEntryEnded)
              ? { error: "browser_unavailable", message: "The isolated browser could not start for this response." }
              : { error: "browser_access_ended", message: new AgentEntryEnded("browser").message }) as never;
          }
          if (ended || signal.aborted || tool === undefined) return text({ error: "browser_access_ended" }) as never;
          // A failed page action is an ordinary tool error; access stays.
          return await tool.call({ ...(args as BrowserInput), browser: "isolated" }, (extra as { signal?: AbortSignal } | undefined)?.signal) as never;
        });
      return server;
    },
  });
  return { extension, close };
}
