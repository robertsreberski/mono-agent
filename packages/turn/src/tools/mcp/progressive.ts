// Compact, on-demand disclosure for the built-in computer-use MCP server.
//
// Instead of declaring every server tool with its full schema, the model sees
// two static tools: one returns selected input schemas from the listing the
// run already holds, the other dispatches one validated call. Both delegate to
// the closures `initPiMcpTools` built for eager registration, so policy,
// timeouts, abort, progress, images, truncation and result details are the
// same. The roster never changes during a run.
import { validateToolArguments } from "@earendil-works/pi-ai";

/** Upper bound on schemas returned by one describe call. */
export const PROGRESSIVE_DESCRIBE_MAX_TOOLS = 8;
const SUMMARY_MAX_CHARS = 96;
const NAME_ECHO_MAX_CHARS = 64;

type InnerTool = {
  readonly name: string;
  readonly description: string;
  readonly parameters: unknown;
  execute(toolCallId: string, params: unknown, signal?: AbortSignal): Promise<unknown>;
};

/** One allowed server tool, keyed by its server-side name. */
export type ProgressiveMcpEntry = { readonly sourceName: string; readonly tool: InnerTool };

/**
 * Server name of the host's built-in computer-use integration, the only server
 * disclosed progressively, and only when the host marks it as built in. Other
 * MCP servers, including a custom same-named one, are declared one tool at a time.
 */
export const COMPUTER_USE_MCP_SERVER_NAME = "computer-use";

export function progressiveMcpToolNames(serverName: string): { readonly describe: string; readonly call: string } {
  return { describe: `mcp__${serverName}__describe`, call: `mcp__${serverName}__call` };
}

/** First sentence or line, whitespace-collapsed and bounded. Deterministic. */
function summary(description: string): string {
  const flat = description.replace(/\s+/gu, " ").trim();
  const sentence = /^(.+?[.!?])(?:\s|$)/u.exec(flat)?.[1] ?? flat;
  return sentence.length <= SUMMARY_MAX_CHARS ? sentence : `${sentence.slice(0, SUMMARY_MAX_CHARS - 1)}…`;
}

function echo(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  return text.length <= NAME_ECHO_MAX_CHARS ? text : `${text.slice(0, NAME_ECHO_MAX_CHARS - 1)}…`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Build the describe/call pair for one server. `entries` must already be
 * policy-filtered, sorted and non-empty; `isAllowed` is rechecked at execution.
 */
export function createProgressiveMcpTools(
  serverName: string,
  entries: readonly ProgressiveMcpEntry[],
  isAllowed: (toolName: string) => boolean,
): readonly [describe: Record<string, unknown>, call: Record<string, unknown>] {
  const names = progressiveMcpToolNames(serverName);
  const byName = new Map<string, InnerTool>();
  for (const entry of entries) if (!byName.has(entry.sourceName)) byName.set(entry.sourceName, entry.tool);
  const toolNames = [...byName.keys()];
  const index = toolNames.map((name) => `- ${name}: ${summary(byName.get(name)!.description)}`).join("\n");

  const resolve = (value: unknown): [string, InnerTool] => {
    const tool = typeof value === "string" ? byName.get(value) : undefined;
    if (tool === undefined || !isAllowed(value as string)) {
      throw new Error(`Unknown or unavailable ${serverName} tool ${JSON.stringify(echo(value))}. Choose a name listed by ${names.describe}.`);
    }
    return [value as string, tool];
  };

  const describe = {
    name: names.describe,
    label: `${serverName} tool schemas`,
    description: `Return input schemas for ${serverName} tools, then invoke one with ${names.call}. `
      + `Request at most ${PROGRESSIVE_DESCRIBE_MAX_TOOLS} names per call. Available tools:\n${index}`,
    parameters: {
      type: "object",
      properties: {
        tools: {
          type: "array",
          description: "Tool names to describe.",
          // Names are listed once, in the call enum and the index above;
          // execute() rejects anything else.
          items: { type: "string" },
          minItems: 1,
          maxItems: PROGRESSIVE_DESCRIBE_MAX_TOOLS,
        },
      },
      required: ["tools"],
      additionalProperties: false,
    },
    async execute(_toolCallId: string, params: unknown) {
      const requested = isPlainObject(params) ? params.tools : undefined;
      if (!Array.isArray(requested) || requested.length === 0 || requested.length > PROGRESSIVE_DESCRIBE_MAX_TOOLS) {
        throw new Error(`${names.describe} requires 1-${PROGRESSIVE_DESCRIBE_MAX_TOOLS} tool names.`);
      }
      const selected = [...new Set(requested)].map((value) => resolve(value));
      const tools = selected.map(([name, tool]) => ({ name, description: tool.description, inputSchema: tool.parameters }));
      return {
        content: [{ type: "text", text: JSON.stringify({ server: serverName, tools }) }],
        details: { server: serverName, described: selected.map(([name]) => name) },
      };
    },
  };

  const call = {
    name: names.call,
    label: `${serverName} tool call`,
    description: `Invoke one ${serverName} tool. Pass its exact name and arguments that match the schema from ${names.describe}.`,
    parameters: {
      type: "object",
      properties: {
        tool: { type: "string", description: "Tool name.", enum: toolNames },
        arguments: { type: "object", description: "Arguments for the selected tool's input schema." },
      },
      required: ["tool", "arguments"],
      additionalProperties: false,
    },
    async execute(toolCallId: string, params: unknown, signal?: AbortSignal) {
      if (!isPlainObject(params)) throw new Error(`${names.call} requires an object with tool and arguments.`);
      const [name, tool] = resolve(params.tool);
      if (!isPlainObject(params.arguments)) throw new Error(`${names.call} requires arguments to be an object.`);
      // Same validator and coercion Pi applies to an eagerly declared tool;
      // a failure throws before anything reaches the server.
      const args = validateToolArguments(
        { name, description: tool.description, parameters: tool.parameters } as Parameters<typeof validateToolArguments>[0],
        { type: "toolCall", id: toolCallId, name, arguments: params.arguments } as Parameters<typeof validateToolArguments>[1],
      );
      return tool.execute(toolCallId, args, signal);
    },
  };

  return [describe, call];
}

/** What the host's lazy connection opens: policy-filtered, sorted entries and the live guard. */
export type LazyProgressiveOpening = { readonly entries: readonly ProgressiveMcpEntry[]; readonly isAllowed: (toolName: string) => boolean };

/** Host-bound lifecycle around a lazily started server; see `lazy-binding.ts`. */
export type LazyProgressiveLifecycle = {
  /** Authorize and start the server, then list it. Called at most once per run. */
  readonly open: (signal: AbortSignal) => Promise<LazyProgressiveOpening>;
  /** Before every action, including the first after `open` confirmed it. */
  readonly gate: (signal: AbortSignal) => Promise<void>;
};

/**
 * The same describe/call names for a server that has not started yet. The
 * roster is stable and carries no tool names, because nothing is listed until
 * the model asks: the first call opens the server through the host (which may
 * refuse), and every call passes the host's gate first. One failure is
 * final for the run; nothing is retried or reopened.
 */
export function createLazyProgressiveMcpTools(
  serverName: string,
  lifecycle: LazyProgressiveLifecycle,
  purpose: { readonly describe: string; readonly call: string },
): readonly [describe: Record<string, unknown>, call: Record<string, unknown>] {
  const names = progressiveMcpToolNames(serverName);
  let opening: Promise<LazyProgressiveOpening> | undefined;
  let failure: Error | undefined;
  const fallbackSignal = new AbortController().signal;

  const ready = async (signal: AbortSignal | undefined): Promise<{ byName: Map<string, InnerTool>; isAllowed: (name: string) => boolean }> => {
    const live = signal ?? fallbackSignal;
    if (live.aborted) throw new Error("tool execution aborted");
    if (failure) throw failure;
    const first = opening === undefined;
    if (first) {
      opening = lifecycle.open(live);
      opening.catch((error: unknown) => { failure = error instanceof Error ? error : new Error(String(error)); });
    }
    const opened = await opening!;
    // Every action passes the host's gate, the first one after confirmation too,
    // so a Stop or cancellation that lands while starting is honored before it.
    await lifecycle.gate(live);
    if (live.aborted) throw new Error("tool execution aborted");
    const byName = new Map<string, InnerTool>();
    for (const entry of opened.entries) if (!byName.has(entry.sourceName)) byName.set(entry.sourceName, entry.tool);
    return { byName, isAllowed: opened.isAllowed };
  };
  const resolve = (opened: { byName: Map<string, InnerTool>; isAllowed: (name: string) => boolean }, value: unknown): [string, InnerTool] => {
    const tool = typeof value === "string" ? opened.byName.get(value) : undefined;
    if (tool === undefined || !opened.isAllowed(value as string)) {
      throw new Error(`Unknown or unavailable ${serverName} tool ${JSON.stringify(echo(value))}. Call ${names.describe} without tools to list them.`);
    }
    return [value as string, tool];
  };

  const describe = {
    name: names.describe,
    label: `${serverName} tool schemas`,
    description: `${purpose.describe} Call without tools to start it and list its tools; then request at most ${PROGRESSIVE_DESCRIBE_MAX_TOOLS} input schemas and invoke one with ${names.call}.`,
    parameters: {
      type: "object",
      properties: {
        tools: {
          type: "array",
          description: "Tool names to describe. Omit to list the available tools.",
          items: { type: "string" },
          maxItems: PROGRESSIVE_DESCRIBE_MAX_TOOLS,
        },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId: string, params: unknown, signal?: AbortSignal) {
      const requested = isPlainObject(params) ? params.tools : undefined;
      if (!isPlainObject(params) || (requested !== undefined && (!Array.isArray(requested) || requested.length > PROGRESSIVE_DESCRIBE_MAX_TOOLS))) {
        throw new Error(`${names.describe} accepts at most ${PROGRESSIVE_DESCRIBE_MAX_TOOLS} tool names.`);
      }
      const opened = await ready(signal);
      if (requested === undefined || requested.length === 0) {
        const listed = [...opened.byName.keys()].filter((name) => opened.isAllowed(name));
        return {
          content: [{ type: "text", text: `${serverName} tools:\n${listed.map((name) => `- ${name}: ${summary(opened.byName.get(name)!.description)}`).join("\n")}` }],
          details: { server: serverName, listed },
        };
      }
      const selected = [...new Set(requested)].map((value) => resolve(opened, value));
      const tools = selected.map(([name, tool]) => ({ name, description: tool.description, inputSchema: tool.parameters }));
      return {
        content: [{ type: "text", text: JSON.stringify({ server: serverName, tools }) }],
        details: { server: serverName, described: selected.map(([name]) => name) },
      };
    },
  };

  const call = {
    name: names.call,
    label: `${serverName} tool call`,
    description: `${purpose.call} Pass a tool name from ${names.describe} and arguments that match its schema.`,
    parameters: {
      type: "object",
      properties: {
        tool: { type: "string", description: "Tool name." },
        arguments: { type: "object", description: "Arguments for the selected tool's input schema." },
      },
      required: ["tool", "arguments"],
      additionalProperties: false,
    },
    async execute(toolCallId: string, params: unknown, signal?: AbortSignal) {
      if (!isPlainObject(params)) throw new Error(`${names.call} requires an object with tool and arguments.`);
      if (typeof params.tool !== "string") throw new Error(`Unknown or unavailable ${serverName} tool ${JSON.stringify(echo(params.tool))}.`);
      if (!isPlainObject(params.arguments)) throw new Error(`${names.call} requires arguments to be an object.`);
      const opened = await ready(signal);
      const [name, tool] = resolve(opened, params.tool);
      const args = validateToolArguments(
        { name, description: tool.description, parameters: tool.parameters } as Parameters<typeof validateToolArguments>[0],
        { type: "toolCall", id: toolCallId, name, arguments: params.arguments } as Parameters<typeof validateToolArguments>[1],
      );
      return tool.execute(toolCallId, args, signal);
    },
  };

  return [describe, call];
}
