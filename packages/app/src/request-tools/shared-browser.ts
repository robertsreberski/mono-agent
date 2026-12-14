import { randomBytes } from "node:crypto";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ConversationHarnessRuntimeOptionsExtension, ConversationHarnessRuntimeOptionsInput, ToolPolicyInput } from "@mono-agent/conversation";
import { mergeSandboxPolicies, networkPolicyAllowsUrl } from "@mono-agent/turn/host/sandbox";
import type { SandboxEngine, SandboxPolicy } from "@mono-agent/turn/host/types";
import { createWebSharedBrowserClient, type WebSharedBrowserConnection } from "@mono-agent/web";
import * as z from "zod/v4";

import { createRequestScopedMcpRuntimeExtension } from "../mcp/request-scoped-mcp.js";
import { BROWSER_INPUT_SCHEMA, type BrowserInput } from "./browser-actions.js";
import type { BrowserTurnScope } from "@mono-agent/channel-operator";
import { bindingFailure, takeBrowserDispatch } from "../channels/browser-intent.js";
import { browserCommandSelection, resolveBrowserCommand } from "./browser-command.js";
import { BrowserCliSession, type BrowserCliOptions } from "./browser-cli.js";
import { createBrowserTool } from "./browser-tool.js";

export const SHARED_BROWSER_MCP_SERVER_NAME = "mono-agent-shared-browser";
export const SHARED_BROWSER_TOOL_NAMES = ["Browser", "BrowserStatus", "BrowserHandoff"] as const;
type SharedBrowserToolName = typeof SHARED_BROWSER_TOOL_NAMES[number];
type Policy = Pick<ToolPolicyInput, "allowedTools" | "disallowedTools">;

/**
 * Keep-alive cadence while BrowserHandoff waits: progress resets the MCP
 * inactivity cap (120 s). The ten-minute wait stays inside the default total
 * cap (45 min), so the tool needs no total-cap exemption.
 */
const HANDOFF_PROGRESS_INTERVAL_MS = 30_000;

export const BROWSER_SCHEMAS = {
  Browser: BROWSER_INPUT_SCHEMA,
  BrowserStatus: z.object({}).strict(),
  BrowserHandoff: z.object({
    reason: z.string().trim().min(1).max(500)
      .refine((value) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value), "reason must not contain control characters")
      .describe("What the user should do in Chrome, in one or two sentences (for example: sign in to the example site, then press Done)."),
    targetId: z.string().min(1).max(128).optional()
      .describe("The tab to show the request on, as BrowserStatus lists it. Omit for the group as a whole."),
  }).strict(),
} as const;

export const BROWSER_DESCRIPTIONS: Record<SharedBrowserToolName, string> = {
  Browser: "Use Browser whenever it helps the task without asking first. Stay in this chat’s shared Chrome group. Snapshot, act on fresh refs, then snapshot again. Never request, enter or capture passwords or one-time codes. Hand off sign-in and human verification.",
  BrowserStatus: "Report shared Chrome for this conversation: whether the user's Chrome is connected, the tab group's tabs (title, url, whether the user shared it and has not been selected yet, whether the user is driving it) and any open handoff. Read-only.",
  BrowserHandoff: "Ask the user to act in their Chrome, for example to sign in, solve a CAPTCHA or approve a second factor, and wait for them. Shows a banner with Done and Cancel in the page and in the console. Blocks until the user answers or ten minutes pass; returns done, cancelled, timeout or ended. Afterwards, check the page before continuing.",
};

/** The app-owned allow/deny boundary, shared with the console tools' aliases. */
export function isSharedBrowserToolAllowed(tool: SharedBrowserToolName | "Bash" | "Exec", policy: Policy): boolean {
  const aliases = tool === "Bash" || tool === "Exec" ? [tool, "*"]
    : [tool, `mcp__${SHARED_BROWSER_MCP_SERVER_NAME}__${tool}`, `mcp__${SHARED_BROWSER_MCP_SERVER_NAME}__*`, "*"];
  return !aliases.some((item) => policy.disallowedTools?.includes(item)) && aliases.some((item) => policy.allowedTools?.includes(item));
}

/**
 * An allowlist must name `Browser` (or allow everything).
 * The server wildcard that already allowed
 * BrowserStatus and BrowserHandoff does not extend to it.
 */
export function isBrowserPolicyAllowed(policy: Policy): boolean {
  return isSharedBrowserToolAllowed("Browser", policy)
    && ["Browser", `mcp__${SHARED_BROWSER_MCP_SERVER_NAME}__Browser`, "*"].some((item) => policy.allowedTools?.includes(item));
}

/** The typed Browser runs processes; it also requires Bash or Exec. */
export function isBrowserToolOffered(policy: Policy): boolean {
  return isBrowserPolicyAllowed(policy)
    && (isSharedBrowserToolAllowed("Bash", policy) || isSharedBrowserToolAllowed("Exec", policy));
}

/** Bind only after the app has acquired its request lease and applied the
 * request's tool, sandbox and protected-state overlays. */
export function createSharedBrowserRuntimeExtension(options: {
  readonly sourceId: string;
  readonly policy: Policy;
  /** The turn's effective sandbox policy: Bash/Exec must be able to reach the loopback relay. */
  readonly sandboxPolicy?: SandboxPolicy;
  /** Test seam: the sandbox network decision (production: the host sandbox's own rule). */
  readonly networkAllowsUrl?: (policy: SandboxPolicy | undefined, url: string) => boolean;
  readonly createClient?: typeof createWebSharedBrowserClient;
  readonly onUnavailable?: (reason: string) => void;
  /**
   * The agent-browser executable the Browser tool runs, exactly as configured
   * (`tools.web.fetch.browserCommand`). Omitted: `agent-browser` on the
   * service PATH, or the copy installed with Mono Agent when the PATH has none.
   */
  readonly browserCommand?: string;
  /** Where the Browser tool's processes start (the agent's workspace). */
  readonly workspace?: string;
  /** The turn's sandbox engine, so Browser runs exactly as sandboxed as Bash. */
  readonly sandboxEngine?: SandboxEngine;
  /** Test seam: the Browser tool's process options. */
  readonly browserCli?: Partial<BrowserCliOptions>;
  /**
   * Use Computer half of a v2 dispatch. Prepares the built-in desktop server
   * for this request; the shared take/bind below admits it, never this hook.
   */
  readonly computer?: (input: ConversationHarnessRuntimeOptionsInput) => Promise<ConversationHarnessRuntimeOptionsExtension>;
  /**
   * Agent-started access for the capabilities this message left neutral
   * (see `agent-entry.ts`). Prepared after the manual half; a refused manual
   * half stops first, and both halves are always cleaned up together.
   */
  readonly agentEntry?: (input: ConversationHarnessRuntimeOptionsInput, overlay?: ConversationHarnessRuntimeOptionsExtension) => Promise<ConversationHarnessRuntimeOptionsExtension>;
}): (input: ConversationHarnessRuntimeOptionsInput, overlay?: ConversationHarnessRuntimeOptionsExtension) => Promise<ConversationHarnessRuntimeOptionsExtension> {
  return async (input, overlay) => {
    const manual = await bindManual(input, overlay);
    if (options.agentEntry === undefined) return manual;
    let entry: ConversationHarnessRuntimeOptionsExtension;
    try { entry = await options.agentEntry(input, overlay); }
    catch (error) { await manual.cleanup?.(); throw error; }
    if (entry.runtimeOptions === undefined && entry.cleanup === undefined) return manual;
    const record = (value: unknown) => (value ?? {}) as Record<string, unknown>;
    const merged: Record<string, unknown> = { ...manual.runtimeOptions, ...entry.runtimeOptions,
      mcpServers: { ...record(manual.runtimeOptions?.mcpServers), ...record(entry.runtimeOptions?.mcpServers) },
      hostCapabilities: { ...record(manual.runtimeOptions?.hostCapabilities), ...record(entry.runtimeOptions?.hostCapabilities) } };
    for (const key of ["mcpServers", "hostCapabilities"]) if (Object.keys(record(merged[key])).length === 0) delete merged[key];
    return { runtimeOptions: merged, cleanup: async () => {
      await Promise.allSettled([manual.cleanup?.(), entry.cleanup?.()]);
    } };
  };

  async function bindManual(input: ConversationHarnessRuntimeOptionsInput, overlay: ConversationHarnessRuntimeOptionsExtension | undefined): Promise<ConversationHarnessRuntimeOptionsExtension> {
    const { request } = input;
    // One take and one bind per message, whatever it selected.
    const dispatch = takeBrowserDispatch(request.metadata, options.sourceId, request.conversationId);
    if (!dispatch) return {};
    const { scope } = dispatch;
    // A complete policy replacement cannot preserve these request servers; refuse it.
    if (request.continuation || overlay?.toolPolicyOverride !== undefined || request.abortSignal.aborted) throw bindingFailure(scope);
    const parts: ConversationHarnessRuntimeOptionsExtension[] = [];
    try {
      if (scope.mode !== undefined) parts.push(await bindBrowser(input, overlay, scope, scope.mode));
      if (scope.computer) {
        if (!options.computer) throw bindingFailure(scope);
        parts.push(await options.computer(input));
      }
      request.abortSignal.throwIfAborted();
      await dispatch.bind();
      request.abortSignal.throwIfAborted();
    } catch {
      await Promise.allSettled(parts.map(async part => part.cleanup?.()));
      options.onUnavailable?.("browser_binding_failed");
      throw bindingFailure(scope);
    }
    const record = (value: unknown) => (value ?? {}) as Record<string, unknown>;
    const runtimeOptions: Record<string, unknown> = {};
    for (const part of parts) {
      Object.assign(runtimeOptions, part.runtimeOptions, {
        mcpServers: { ...record(runtimeOptions.mcpServers), ...record(part.runtimeOptions?.mcpServers) },
        hostCapabilities: { ...record(runtimeOptions.hostCapabilities), ...record(part.runtimeOptions?.hostCapabilities) },
        requiredMcpTools: { ...record(runtimeOptions.requiredMcpTools), ...record(part.runtimeOptions?.requiredMcpTools) },
      });
    }
    // Chosen together, neither half may be dropped later: the run must also
    // offer the selected Browser tool itself, not just a helper, or it stops
    // before inference. Chrome alone keeps its existing behavior.
    if (scope.mode !== undefined && scope.computer) {
      runtimeOptions.requiredMcpTools = { ...record(runtimeOptions.requiredMcpTools), [SHARED_BROWSER_MCP_SERVER_NAME]: ["Browser"] };
    }
    if (Object.keys(record(runtimeOptions.requiredMcpTools)).length === 0) delete runtimeOptions.requiredMcpTools;
    return { runtimeOptions, cleanup: async () => { await Promise.all(parts.map(async part => part.cleanup?.())); } };
  }

  async function bindBrowser(input: ConversationHarnessRuntimeOptionsInput, overlay: ConversationHarnessRuntimeOptionsExtension | undefined,
    scope: BrowserTurnScope, mode: "shared" | "isolated"): Promise<ConversationHarnessRuntimeOptionsExtension> {
    const { request } = input;
    const shared = mode === "shared";
    const runtime = overlay?.runtimeOptions;
    // Never extend a static allowlist from another request tool.
    const denied = runtime?.disallowedTools as readonly string[] | undefined;
    const policy = { ...options.policy, disallowedTools: [...(options.policy.disallowedTools ?? []), ...(denied ?? [])] };
    if (!isBrowserToolOffered(policy) || process.platform === "win32") throw bindingFailure();
    const tools = SHARED_BROWSER_TOOL_NAMES.filter(tool => tool === "Browser" || (shared && isSharedBrowserToolAllowed(tool, policy)));
    const sandboxPolicy = mergeSandboxPolicies(options.sandboxPolicy, runtime?.sandboxPolicy as SandboxPolicy | undefined);
    const sandboxEngine = (runtime?.sandboxEngine as SandboxEngine | undefined) ?? options.sandboxEngine;
    const allows = options.networkAllowsUrl ?? networkPolicyAllowsUrl;
    if ((sandboxPolicy?.mode === "native" && (!sandboxEngine || (!shared && ["none", "localhost"].includes(sandboxPolicy.network.mode))))
      || (shared && !allows(sandboxPolicy, "http://127.0.0.1/"))) throw bindingFailure();
    const grants: Extract<WebSharedBrowserConnection, { status: "connected" }>[] = [];
    let closed = false;
    let browserTool: ReturnType<typeof createBrowserTool> | undefined;
    let bound: ConversationHarnessRuntimeOptionsExtension | undefined;
    const cleanup = async () => {
      if (closed) return;
      closed = true;
      try { await bound?.cleanup?.(); } finally {
        try { await Promise.allSettled(grants.map(async grant => grant.revoke())); }
        finally { await browserTool?.close(); }
      }
    };
    const grant = async (client: "commands" | "tool") => {
      request.abortSignal.throwIfAborted();
      const result = await (options.createClient ?? createWebSharedBrowserClient)({
        sourceId: scope.sourceId, threadId: scope.threadId, turnId: scope.turnId, client, admission: scope,
      });
      if (result.status !== "connected") throw bindingFailure();
      grants.push(result);
      if (!allows(sandboxPolicy, result.endpoint.replace(/^ws:/u, "http:"))) throw bindingFailure();
      return result;
    };
    try {
      const cli = await resolveBrowserCommand({
        ...browserCommandSelection(options.browserCommand), workspace: options.workspace ?? process.cwd(),
        ...options.browserCli,
        ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }),
        ...(sandboxEngine === undefined ? {} : { sandboxEngine }),
      }, request.abortSignal);
      if (!cli || (await BrowserCliSession.checkVersion(cli, AbortSignal.any([request.abortSignal, AbortSignal.timeout(5_000)]))).state !== "compatible") throw bindingFailure();
      const connected = shared ? await grant("commands") : undefined;
      const toolConnection = shared ? await grant("tool") : undefined;
      if (connected && connected.endpoint === toolConnection?.endpoint) throw bindingFailure();
      const environment = !connected ? {} : { toolEnvironment: {
        schema: 1 as const, values: { AGENT_BROWSER_CDP: connected.endpoint, AGENT_BROWSER_SESSION: `mono-${randomBytes(8).toString("hex")}` },
      } };
      browserTool = createBrowserTool({ mode, shared: toolConnection, turnSignal: request.abortSignal, cli });
      const extension = createRequestScopedMcpRuntimeExtension({
        serverName: SHARED_BROWSER_MCP_SERVER_NAME,
        startingMessage: "Shared Chrome tools are starting",
        // Private: its URL is never echoed, and its tools may keep their small
        // structured outcome when a large answer is compacted.
        privateCapability: true,
        createServer: () => {
          const server = new McpServer({ name: SHARED_BROWSER_MCP_SERVER_NAME, version: "1.0.0" });
          for (const tool of tools) {
            const description = shared ? BROWSER_DESCRIPTIONS[tool]
              : 'Use this fresh browser without asking first whenever helpful. Set browser: "isolated" on every action. No logins. Never request, enter or capture passwords or one-time codes.';
            server.registerTool(tool, { description, inputSchema: BROWSER_SCHEMAS[tool] }, async (args: Record<string, unknown>, extra: unknown) => {
              if (tool === "Browser") {
                if (closed || input.request.abortSignal.aborted) return text({ error: "shared_browser_revoked" }, true);
                return await browserTool!.call(args as BrowserInput, (extra as { signal?: AbortSignal } | undefined)?.signal) as never;
              }
              if (connected === undefined) {
                return text({ error: "shared_browser_revoked" }, true);
              }
              if (closed || input.request.abortSignal.aborted) return text({ error: "shared_browser_revoked" }, true);
              return await chromeHelper(connected, tool, args, extra, input.request.abortSignal);
            });
          }
          return server;
        },
      });
      bound = await extension(input);
      if (!(bound.runtimeOptions?.mcpServers as Record<string, unknown> | undefined)?.[SHARED_BROWSER_MCP_SERVER_NAME]
        || !await cli.unchanged?.()) throw bindingFailure();
      return {
        runtimeOptions: { ...bound.runtimeOptions, ...environment,
          hostCapabilities: Object.fromEntries(tools.map(tool => [tool, { available: true }])) },
        cleanup,
      };
    } catch (error) {
      await cleanup().catch(() => undefined);
      throw error;
    }
  }
}

function abortSignalOf(extra: unknown, turn: AbortSignal): AbortSignal {
  const signal = (extra as { signal?: AbortSignal } | undefined)?.signal;
  return signal === undefined ? turn : AbortSignal.any([signal, turn]);
}

async function sendProgress(extra: unknown, elapsedSeconds: number): Promise<void> {
  const handler = extra as { _meta?: { progressToken?: string | number }; sendNotification?: (notification: unknown) => Promise<void> };
  const progressToken = handler?._meta?.progressToken;
  if (progressToken === undefined || handler.sendNotification === undefined) return;
  try {
    await handler.sendNotification({ method: "notifications/progress", params: { progressToken, progress: elapsedSeconds, message: `waiting for the user in Chrome (${String(elapsedSeconds)}s)` } });
  } catch {
    // Keep-alive only; a lost notification never fails the handoff.
  }
}

const text = (value: unknown, isError = false) => ({ ...(isError ? { isError: true } : {}), content: [{ type: "text" as const, text: JSON.stringify(value) }] });

function errorCode(error: unknown): string {
  const candidate = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
  return /^[a-z_]{1,64}$/u.test(candidate) ? candidate : "shared_browser_unavailable";
}

export async function chromeHelper(connected: Extract<WebSharedBrowserConnection, { status: "connected" }>,
  tool: "BrowserStatus" | "BrowserHandoff", args: Record<string, unknown>, extra: unknown, turn: AbortSignal) {
  try {
    if (tool === "BrowserStatus") return text(await connected.describe());
    const started = Date.now();
    const keepAlive = setInterval(() => { void sendProgress(extra, Math.round((Date.now() - started) / 1000)); }, HANDOFF_PROGRESS_INTERVAL_MS);
    try {
      const outcome = await connected.handoff({
        reason: String(args.reason),
        ...(typeof args.targetId === "string" ? { targetId: args.targetId } : {}),
      }, abortSignalOf(extra, turn));
      return text({ outcome });
    } finally {
      clearInterval(keepAlive);
    }
  } catch (error) {
    return text({ error: errorCode(error) }, true);
  }
}
