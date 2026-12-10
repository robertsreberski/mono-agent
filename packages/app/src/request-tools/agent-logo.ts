import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolPolicyInput } from "@mono-agent/conversation";
import { AGENT_LOGO_FORMATS, createWebAgentLogoClient, WebConsoleError } from "@mono-agent/web";
import * as z from "zod/v4";
import type { RuntimeOptionsExtension } from "../composition/runtime-option-extensions.js";
import { createRequestScopedMcpRuntimeExtension } from "../mcp/request-scoped-mcp.js";
import { workspaceAgentLogoReader } from "./agent-logo-file.js";

export const AGENT_LOGO_SERVER = "mono-agent-agent-logo";
const TOOL = "SetAgentLogo";
const NAMES = [TOOL, `mcp__${AGENT_LOGO_SERVER}__${TOOL}`, `mcp__${AGENT_LOGO_SERVER}__*`];
const INPUT = z.strictObject({ path: z.string().min(1).max(4096).describe("A workspace-relative or absolute path inside the workspace.") });

export function isSetAgentLogoToolAllowed(policy: ToolPolicyInput | undefined): boolean {
  return !(policy?.disallowedTools?.includes("*") || NAMES.some((name) => policy?.disallowedTools?.includes(name)))
    && (policy?.allowedTools?.includes("*") === true || NAMES.some((name) => policy?.allowedTools?.includes(name)));
}

export function createSetAgentLogoRuntimeExtension(options: {
  readonly sourceId: string;
  readonly workspace: string;
  readonly privateRoots: readonly string[];
  readonly policy: ToolPolicyInput;
  readonly createClient?: typeof createWebAgentLogoClient;
}): RuntimeOptionsExtension {
  const read = workspaceAgentLogoReader(options.workspace, options.privateRoots);
  return async (input) => {
    const none = { runtimeOptions: {}, cleanup: async () => {} };
    const { metadata, conversationId, abortSignal, continuation } = input.request;
    const web = metadata?.web as Record<string, unknown> | undefined;
    const hint = web?.agentLogo as Record<string, unknown> | undefined;
    if (!isSetAgentLogoToolAllowed(options.policy) || metadata?.source !== "web" || hint?.schema !== 1
      || web?.trigger !== undefined || typeof web?.ownerText !== "string" || typeof web.threadId !== "string"
      || typeof web.turnId !== "string" || continuation?.toolsDisabled === true || abortSignal.aborted
      || conversationId.replace(/#\d{4}-\d{2}-\d{2}$/u, "") !== `web:${web.threadId}`) return none;
    let write: Awaited<ReturnType<typeof createWebAgentLogoClient>>;
    try {
      write = await (options.createClient ?? createWebAgentLogoClient)({ sourceId: options.sourceId, threadId: web.threadId, turnId: web.turnId });
    } catch { return none; }
    if (abortSignal.aborted) return none;
    return await createRequestScopedMcpRuntimeExtension({
      serverName: AGENT_LOGO_SERVER,
      privateCapability: true,
      startingMessage: "Agent logo tool is starting",
      toolCallError: (tool, args) => tool === TOOL && !INPUT.safeParse(args).success ? "invalid_agent_logo_path" : undefined,
      createServer: () => {
        const server = new McpServer({ name: AGENT_LOGO_SERVER, version: "1.0.0" });
        server.registerTool(TOOL, {
          title: "Set agent logo",
          description: `Set or replace your own web console logo from a workspace image. Call only when the user asks you to change your logo. Only the operator can remove it. ${AGENT_LOGO_FORMATS}`,
          inputSchema: INPUT,
        }, async ({ path }) => {
          const failure = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });
          const revoked = "This turn can no longer set the logo. Ask again in a new web conversation turn or use About this agent.";
          if (abortSignal.aborted) return failure(revoked);
          let bytes: Buffer<ArrayBuffer>;
          try { bytes = await read(path); } catch (error) { return failure((error as Error).message); }
          if (abortSignal.aborted) return failure(revoked);
          try {
            const logoUrl = await write(bytes);
            return { content: [{ type: "text" as const, text: "Agent logo saved." }], structuredContent: { logoUrl } };
          } catch (error) {
            if (error instanceof WebConsoleError && ["console_tool_delivery_unknown", "agent_logo_refused"].includes(error.code)) {
              return failure(error.message);
            }
            return failure("Logo write outcome is unknown. Check About this agent; do not automatically retry.");
          }
        });
        return server;
      },
    })(input);
  };
}
