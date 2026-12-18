import { ASK_PARENT_PARAMETERS, normalizeAskParentQuestion } from "@mono-agent/turn/tools";

const SERVER = "mono-parent";
const TOOL = "ask_parent";

export function parentQuestionInstruction(available: boolean): string {
  return available
    ? `Parent questions: if you need your parent's direction, call the ${TOOL} tool (server ${SERVER}) once with {question, options?}, then end your turn; the reply arrives as your next message. You cannot contact the user.`
    : "Parent questions: unavailable this turn; reply with your final answer.";
}

// Trust the CLI's MCP identity, not display titles or the tool kind (also used for shell commands).
export function isBridgeCall(input: unknown): input is { Arguments?: unknown } {
  const call = input as { ServerName?: unknown; ToolName?: unknown } | null;
  return call?.ServerName === SERVER && call.ToolName === TOOL;
}

export function bridgeQuestion(input: unknown) {
  if (!isBridgeCall(input)) return undefined;
  try { return normalizeAskParentQuestion(input.Arguments); }
  catch { return null; } // A completed but invalid call supplies no question.
}

// Inert stdio MCP server. The host takes the question from ACP, not this process.
const ASK_PARENT_SHIM = String.raw`
const tool = ${JSON.stringify({ name: TOOL,
  description: "Ask your parent agent one question, then end your turn. The reply arrives as your next message. This does not contact the user.",
  inputSchema: ASK_PARENT_PARAMETERS })};
let buffer = "";
process.stdin.setEncoding("utf8").on("data", chunk => {
  buffer += chunk;
  if (Buffer.byteLength(buffer) > 1024 * 1024) process.exit(1);
  const lines = buffer.split("\n");
  buffer = lines.pop();
  for (const line of lines) {
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    const { id, method, params } = message ?? {};
    if (id === undefined || typeof method !== "string") continue;
    const send = body => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...body }) + "\n");
    if (method === "initialize") send({ result: {
      protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
      capabilities: { tools: {} }, serverInfo: { name: ${JSON.stringify(SERVER)}, version: "1.0.0" }
    } });
    else if (method === "ping") send({ result: {} });
    else if (method === "tools/list") send({ result: { tools: [tool] } });
    else if (method === "tools/call" && params?.name === tool.name) send({ result: { content: [{ type: "text",
      text: "Question recorded. It reaches your parent only if this turn ends normally. End your turn now with a one-line note and no further tool calls; the reply arrives as your next message."
    }] } });
    else if (method === "tools/call") send({ error: { code: -32602, message: "Unknown tool" } });
    else send({ error: { code: -32601, message: "Method not found" } });
  }
});`;

export function bridgeServer() {
  return { name: SERVER, command: process.execPath, args: ["-e", ASK_PARENT_SHIM], env: [] };
}
