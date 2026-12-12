import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolPolicyInput } from "@mono-agent/conversation";
import { networkPolicyAllowsUrl } from "@mono-agent/turn/host/sandbox";
import type { SandboxPolicy } from "@mono-agent/turn/host/types";
import { createWebSharedBrowserClient, type WebSharedBrowserConnection } from "@mono-agent/web";
import * as z from "zod/v4";

import { createRequestScopedMcpRuntimeExtension } from "../mcp/request-scoped-mcp.js";
import type { RuntimeOptionsExtension } from "../composition/runtime-option-extensions.js";

export const SHARED_BROWSER_MCP_SERVER_NAME = "mono-agent-shared-browser";
export const SHARED_BROWSER_TOOL_NAMES = ["BrowserStatus", "BrowserHandoff"] as const;
type SharedBrowserToolName = typeof SHARED_BROWSER_TOOL_NAMES[number];
type Policy = Pick<ToolPolicyInput, "allowedTools" | "disallowedTools">;

/**
 * Keep-alive cadence while BrowserHandoff waits: progress resets the MCP
 * inactivity cap (120 s). The ten-minute wait stays inside the default total
 * cap (45 min), so the tool needs no total-cap exemption.
 */
const HANDOFF_PROGRESS_INTERVAL_MS = 30_000;

const SCHEMAS = {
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
 * How agent-browser should use the user's Chrome; shown on every connected
 * turn, because that is exactly when it applies and existing agents need no
 * new skill selection to receive it.
 */
function connectedGuidance(groupTitle: string, tools: readonly SharedBrowserToolName[]): string {
  return [
    `<shared_chrome status="connected" group=${JSON.stringify(groupTitle)}>`,
    "Browser commands (agent-browser through Bash or Exec) drive the user's own Chrome in this conversation's tab group. The user is signed in to their sites there and may watch or take over. AGENT_BROWSER_CDP and AGENT_BROWSER_SESSION are already set: run agent-browser without --cdp, --session or connect.",
    "- A tab the user shares appears in `agent-browser tab list` from your next command; switch to it with `agent-browser tab <id>` before acting on it.",
    `- "The user is driving this tab" means wait${tools.includes("BrowserHandoff") ? ", or call BrowserHandoff when you need the user to sign in, solve a CAPTCHA or approve a second factor" : " and ask the user"}; never work around it.`,
    "- \"Shared Chrome is not connected\" means stop browsing and tell the user. Switch to an isolated browser only explicitly, with the command that error names.",
    "- Never read, set or clear cookies, storage, permissions or browser settings, and never save or load browser state.",
    ...(tools.includes("BrowserStatus") ? ["- BrowserStatus lists the group's tabs and who is driving."] : []),
    "</shared_chrome>",
  ].join("\n");
}

function unavailableNotice(reason: string): string {
  const why = reason === "sandbox_blocks_loopback"
    ? "this agent's sandbox network policy blocks the loopback address of the console's browser relay, so agent-browser cannot reach the user's Chrome"
    : reason === "extension_not_connected"
      ? "mono-agent for Chrome is not connected to the console"
      : "the console could not grant it for this turn";
  return [
    `<shared_chrome status="unavailable" reason=${JSON.stringify(reason)}>`,
    `Shared Chrome is NOT available (${why}). agent-browser will start an isolated headless browser without the user's logins. Say so when it matters for the user's request.`,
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
}): RuntimeOptionsExtension {
  return async (input) => {
    const none = { runtimeOptions: {}, cleanup: async () => {} };
    const metadata = input.request.metadata;
    const web = metadata?.web as Record<string, unknown> | undefined;
    const hint = web?.sharedBrowser as Record<string, unknown> | undefined;
    const commandTools = isSharedBrowserToolAllowed("Bash", options.policy) || isSharedBrowserToolAllowed("Exec", options.policy);
    const tools = SHARED_BROWSER_TOOL_NAMES.filter((tool) => isSharedBrowserToolAllowed(tool, options.policy));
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

    const decoration = connected === undefined ? unavailableNotice(connection.status === "unavailable" ? connection.reason : "shared_browser_unavailable")
      : connectedGuidance(connected.group.title, tools);
    const decorateUserMessage = (message: string): string => `${message}\n\n${decoration}`;
    const environment = connected === undefined || !commandTools ? {} : {
      toolEnvironment: {
        schema: 1 as const,
        values: { AGENT_BROWSER_CDP: connected.endpoint, AGENT_BROWSER_SESSION: `mono-${threadId.replace(/[^A-Za-z0-9]/gu, "").slice(0, 8) || "web"}` },
      },
    };
    const revoke = async (): Promise<void> => { await connected?.revoke(); };
    if (tools.length === 0) return { runtimeOptions: environment, decorateUserMessage, cleanup: revoke };

    let closed = false;
    const text = (value: unknown, isError = false) => ({ ...(isError ? { isError: true } : {}), content: [{ type: "text" as const, text: JSON.stringify(value) }] });
    const extension = createRequestScopedMcpRuntimeExtension({
      serverName: SHARED_BROWSER_MCP_SERVER_NAME,
      startingMessage: "Shared Chrome tools are starting",
      createServer: () => {
        const server = new McpServer({ name: SHARED_BROWSER_MCP_SERVER_NAME, version: "1.0.0" });
        for (const tool of tools) {
          server.registerTool(tool, { description: DESCRIPTIONS[tool], inputSchema: SCHEMAS[tool] }, async (args: Record<string, unknown>, extra: unknown) => {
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
        hostCapabilities: Object.fromEntries(tools.map((tool) => [tool, { available: connected !== undefined, ...(connected === undefined ? { reason: "shared_chrome_unavailable" } : {}) }])),
      },
      decorateUserMessage,
      cleanup: async () => {
        closed = true;
        try { await bound.cleanup?.(); } finally { await revoke(); }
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
