import { createHash } from "node:crypto";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolPolicyInput } from "@mono-agent/conversation";
import { networkPolicyAllowsUrl } from "@mono-agent/turn/host/sandbox";
import type { SandboxEngine, SandboxPolicy } from "@mono-agent/turn/host/types";
import { createWebSharedBrowserClient, type WebSharedBrowserConnection } from "@mono-agent/web";
import * as z from "zod/v4";

import { createRequestScopedMcpRuntimeExtension } from "../mcp/request-scoped-mcp.js";
import type { RuntimeOptionsExtension } from "../composition/runtime-option-extensions.js";
import { BROWSER_INPUT_SCHEMA, type BrowserInput } from "./browser-actions.js";
import type { BrowserCliOptions } from "./browser-cli.js";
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

const SCHEMAS = {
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

const DESCRIPTIONS: Record<SharedBrowserToolName, string> = {
  Browser: "Use a web browser, one typed action per call. In web conversations it drives this conversation's tab group in the user's own Chrome (shared, with their logins; the user sees each step and may take over); browser: \"isolated\" uses a fresh browser without their logins that closes when this turn ends. Take a snapshot, act on its refs, and snapshot again after the page changes. Never type passwords or one-time codes: call BrowserHandoff instead.",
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
 * Whether a turn gets the `Browser` tool at all. It runs agent-browser
 * processes, so it never grants more than the agent's own commands could:
 * `Bash` or `Exec` must be allowed too, and an allowlist must name `Browser`
 * (or allow everything). The server wildcard that already allowed
 * BrowserStatus and BrowserHandoff does not extend to it.
 */
export function isBrowserToolOffered(policy: Policy): boolean {
  return isSharedBrowserToolAllowed("Browser", policy)
    && ["Browser", `mcp__${SHARED_BROWSER_MCP_SERVER_NAME}__Browser`, "*"].some((item) => policy.allowedTools?.includes(item))
    && (isSharedBrowserToolAllowed("Bash", policy) || isSharedBrowserToolAllowed("Exec", policy));
}

/**
 * How agent-browser should use the user's Chrome; shown on every connected
 * turn, because that is exactly when it applies and existing agents need no
 * new skill selection to receive it.
 */
function connectedGuidance(groupTitle: string, tools: readonly SharedBrowserToolName[]): string {
  return [
    `<shared_chrome status="connected" group=${JSON.stringify(groupTitle)}>`,
    ...(tools.includes("Browser") ? [
      "Use the Browser tool for web pages: it drives the user's own Chrome in this conversation's tab group, and the user sees each step in the conversation. Snapshot first, act on its refs, snapshot again after the page changes. For anything the user must type or approve (sign-in, passwords, one-time codes, CAPTCHAs), call BrowserHandoff with a reason that says where, for example \"Sign in to the shop in Chrome, then press Done\".",
      "agent-browser through Bash or Exec reaches the same tab group for things Browser does not do; the user does not see those steps.",
    ] : []),
    "Browser commands (agent-browser through Bash or Exec) drive the user's own Chrome in this conversation's tab group. The user is signed in to their sites there and may watch or take over. AGENT_BROWSER_CDP and AGENT_BROWSER_SESSION are already set: run agent-browser without --cdp, --session or connect.",
    `- A tab the user shares (with Share in Chrome's side panel, or by dragging it into the group)${tools.includes("BrowserStatus") ? " is listed by BrowserStatus, and" : ""} appears in \`agent-browser tab list\` from your next command once you have a tab of your own; switch to it with \`agent-browser tab <id>\` before acting on it.`,
    `- "The user is driving this tab" means wait${tools.includes("BrowserHandoff") ? ", or call BrowserHandoff when you need the user to sign in, solve a CAPTCHA or approve a second factor" : " and ask the user"}; never work around it.`,
    "- \"Shared Chrome is not connected\" means stop browsing and tell the user. Switch to an isolated browser only explicitly, with the command that error names.",
    "- Never read, set or clear cookies, storage, permissions or browser settings, and never save or load browser state.",
    ...(tools.includes("BrowserStatus") ? ["- BrowserStatus lists the group's tabs and who is driving."] : []),
    "</shared_chrome>",
  ].join("\n");
}

function unavailableNotice(reason: string, browserTool: boolean): string {
  const why = reason === "sandbox_blocks_loopback"
    ? "this agent's sandbox network policy blocks the loopback address of the console's browser relay, so agent-browser cannot reach the user's Chrome"
    : reason === "extension_not_connected"
      ? "mono-agent for Chrome is not connected to the console"
      : "the console could not grant it for this turn";
  return [
    `<shared_chrome status="unavailable" reason=${JSON.stringify(reason)}>`,
    `Shared Chrome is NOT available (${why}). agent-browser will start an isolated headless browser without the user's logins. Say so when it matters for the user's request.`,
    ...(browserTool ? ["The Browser tool works only with browser: \"isolated\" this turn: a fresh browser without the user's logins that closes when the turn ends. Tell the user when you use it."] : []),
    "</shared_chrome>",
  ].join("\n");
}

/**
 * Shared Chrome for one owner web-console turn (PLAN §2.4): the console's
 * `metadata.web.sharedBrowser` hint asks; the console grants a turn-bound CDP
 * endpoint (or says Chrome is away); Bash/Exec get `AGENT_BROWSER_CDP` and
 * `AGENT_BROWSER_SESSION`; the model is told either way, never silently
 * switched to a headless browser; cleanup revokes the capability.
 */
export function createSharedBrowserRuntimeExtension(options: {
  readonly sourceId: string;
  readonly policy: Policy;
  /** The turn's effective sandbox policy: Bash/Exec must be able to reach the loopback relay. */
  readonly sandboxPolicy?: SandboxPolicy;
  /** Test seam: the sandbox network decision (production: the host sandbox's own rule). */
  readonly networkAllowsUrl?: (policy: SandboxPolicy | undefined, url: string) => boolean;
  readonly createClient?: typeof createWebSharedBrowserClient;
  readonly onUnavailable?: (reason: string) => void;
  /** The agent-browser executable the Browser tool runs (`tools.web.fetch.browserCommand`). */
  readonly browserCommand?: string;
  /** Where the Browser tool's processes start (the agent's workspace). */
  readonly workspace?: string;
  /** The turn's sandbox engine, so Browser runs exactly as sandboxed as Bash. */
  readonly sandboxEngine?: SandboxEngine;
  /** Test seam: the Browser tool's process options. */
  readonly browserCli?: Partial<BrowserCliOptions>;
}): RuntimeOptionsExtension {
  return async (input) => {
    const none = { runtimeOptions: {}, cleanup: async () => {} };
    const metadata = input.request.metadata;
    const web = metadata?.web as Record<string, unknown> | undefined;
    const hint = web?.sharedBrowser as Record<string, unknown> | undefined;
    const commandTools = isSharedBrowserToolAllowed("Bash", options.policy) || isSharedBrowserToolAllowed("Exec", options.policy);
    const tools = SHARED_BROWSER_TOOL_NAMES.filter((tool) => tool === "Browser" ? isBrowserToolOffered(options.policy) : isSharedBrowserToolAllowed(tool, options.policy));
    // D10: an owner web-console turn the console marked; never cron, webhook or channel turns.
    const eligible = metadata?.source === "web" && hint?.schema === 1 && web?.trigger === undefined
      && typeof web?.threadId === "string" && typeof web.turnId === "string"
      && input.request.conversationId.replace(/#\d{4}-\d{2}-\d{2}$/u, "") === `web:${web.threadId}`
      && !input.request.abortSignal.aborted;
    if (!eligible || (!commandTools && tools.length === 0)) return none;
    const threadId = web!.threadId as string;

    let connection: WebSharedBrowserConnection;
    try {
      connection = await (options.createClient ?? createWebSharedBrowserClient)({ sourceId: options.sourceId, threadId, turnId: web!.turnId as string });
    } catch (error) {
      connection = { status: "unavailable", reason: errorCode(error) };
    }
    if (connection.status === "connected") {
      const relay = connection.endpoint.replace(/^ws:/u, "http:");
      if (!(options.networkAllowsUrl ?? networkPolicyAllowsUrl)(options.sandboxPolicy, relay)) {
        await connection.revoke();
        connection = { status: "unavailable", reason: "sandbox_blocks_loopback" };
      }
    }
    if (connection.status === "unavailable") options.onUnavailable?.(connection.reason);
    const connected = connection.status === "connected" ? connection : undefined;
    // The typed Browser tool holds its own capability, so its "current tab"
    // is the one its own browser session drove, never the commands' tab.
    let toolConnection: Extract<WebSharedBrowserConnection, { status: "connected" }> | undefined;
    let toolUnavailable: string | undefined;
    if (connected !== undefined && tools.includes("Browser")) {
      try {
        const granted = await (options.createClient ?? createWebSharedBrowserClient)({ sourceId: options.sourceId, threadId, turnId: web!.turnId as string, client: "tool" });
        if (granted.status === "connected") toolConnection = granted;
        else toolUnavailable = granted.reason;
      } catch (error) {
        toolUnavailable = errorCode(error);
      }
    }

    const unavailableReason = connection.status === "unavailable" ? connection.reason : "shared_browser_unavailable";
    const decoration = connected === undefined ? unavailableNotice(unavailableReason, tools.includes("Browser"))
      : connectedGuidance(connected.group.title, tools);
    const decorateUserMessage = (message: string): string => `${message}\n\n${decoration}`;
    // One fresh agent-browser session per turn: a later turn (with a new
    // endpoint) or another conversation never reuses this turn's daemon.
    const bashSession = `mono-${createHash("sha256").update(`${options.sourceId}\u0000${threadId}\u0000${String(web!.turnId)}`).digest("hex").slice(0, 16)}`;
    const environment = connected === undefined || !commandTools ? {} : {
      toolEnvironment: {
        schema: 1 as const,
        values: { AGENT_BROWSER_CDP: connected.endpoint, AGENT_BROWSER_SESSION: bashSession },
      },
    };
    const revoke = async (): Promise<void> => {
      await Promise.all([connected?.revoke(), toolConnection?.revoke()]);
    };
    if (tools.length === 0) return { runtimeOptions: environment, decorateUserMessage, cleanup: revoke };

    let closed = false;
    const browserTool = tools.includes("Browser") ? createBrowserTool({
      shared: toolConnection,
      unavailableReason: toolUnavailable ?? unavailableReason,
      turnSignal: input.request.abortSignal,
      cli: {
        command: options.browserCommand ?? "agent-browser",
        workspace: options.workspace ?? process.cwd(),
        ...(options.sandboxPolicy === undefined ? {} : { sandboxPolicy: options.sandboxPolicy }),
        ...(options.sandboxEngine === undefined ? {} : { sandboxEngine: options.sandboxEngine }),
        ...options.browserCli,
      },
    }) : undefined;
    const text = (value: unknown, isError = false) => ({ ...(isError ? { isError: true } : {}), content: [{ type: "text" as const, text: JSON.stringify(value) }] });
    const extension = createRequestScopedMcpRuntimeExtension({
      serverName: SHARED_BROWSER_MCP_SERVER_NAME,
      startingMessage: "Shared Chrome tools are starting",
      // Private: its URL is never echoed, and its tools may keep their small
      // structured outcome when a large answer is compacted.
      privateCapability: true,
      createServer: () => {
        const server = new McpServer({ name: SHARED_BROWSER_MCP_SERVER_NAME, version: "1.0.0" });
        for (const tool of tools) {
          server.registerTool(tool, { description: DESCRIPTIONS[tool], inputSchema: SCHEMAS[tool] }, async (args: Record<string, unknown>, extra: unknown) => {
            if (tool === "Browser") {
              if (closed || input.request.abortSignal.aborted) return text({ error: "shared_browser_revoked" }, true);
              return await browserTool!.call(args as BrowserInput, (extra as { signal?: AbortSignal } | undefined)?.signal) as never;
            }
            if (connected === undefined) {
              return text({ connected: false, reason: connection.status === "unavailable" ? connection.reason : "shared_browser_unavailable" }, tool === "BrowserHandoff");
            }
            if (closed || input.request.abortSignal.aborted) return text({ error: "shared_browser_revoked" }, true);
            try {
              if (tool === "BrowserStatus") return text(await connected.describe());
              const started = Date.now();
              const keepAlive = setInterval(() => { void sendProgress(extra, Math.round((Date.now() - started) / 1000)); }, HANDOFF_PROGRESS_INTERVAL_MS);
              try {
                const outcome = await connected.handoff({
                  reason: String(args.reason),
                  ...(typeof args.targetId === "string" ? { targetId: args.targetId } : {}),
                }, abortSignalOf(extra, input.request.abortSignal));
                return text({ outcome });
              } finally {
                clearInterval(keepAlive);
              }
            } catch (error) {
              return text({ error: errorCode(error) }, true);
            }
          });
        }
        return server;
      },
    });
    const bound = await extension(input);
    return {
      ...bound,
      runtimeOptions: {
        ...bound.runtimeOptions,
        ...environment,
        // Browser stays available without shared Chrome: it can still use an isolated browser, when asked.
        hostCapabilities: Object.fromEntries(tools.map((tool) => [tool, tool === "Browser" || connected !== undefined
          ? { available: true } : { available: false, reason: "shared_chrome_unavailable" }])),
      },
      decorateUserMessage,
      cleanup: async () => {
        closed = true;
        // Revoke before closing the Browser tool's sessions: once the relay has
        // closed their sockets, nothing a closing daemon sends reaches the user's tabs.
        try { await bound.cleanup?.(); } finally {
          try { await revoke(); } finally { await browserTool?.close(); }
        }
      },
    };
  };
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

function errorCode(error: unknown): string {
  const candidate = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
  return /^[a-z_]{1,64}$/u.test(candidate) ? candidate : "shared_browser_unavailable";
}
