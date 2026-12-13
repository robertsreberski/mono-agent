import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, getCurrentTools, normalizeContext, toToolDeclaration, validateToolArguments, type Model, type SimpleStreamOptions, type StreamFunction } from "@earendil-works/pi-ai";
import { generateEngineTurnResponse, preparePiNativeDispatch } from "../../execution/pi/run.js";
import { streamSimple as openaiCompletions } from "@earendil-works/pi-ai/api/openai-completions";
import { streamSimple as openaiResponses } from "@earendil-works/pi-ai/api/openai-responses";
import { streamSimple as anthropic } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as google } from "@earendil-works/pi-ai/api/google-generative-ai";
import { createToolContext, updateToolContext } from "../../tools/shared/tool-context.js";
import { createFakeSandbox } from "../helpers/fake-sandbox.js";
import { closePiMcpClients, initPiMcpTools } from "../../tools/mcp/tools.js";
import { PROGRESSIVE_DESCRIBE_MAX_TOOLS } from "../../tools/mcp/progressive.js";
import { createLazyMcpBinding } from "../../tools/mcp/lazy-binding.js";
import { APP_REPLY_PRESENTATION } from "../../tools/mcp/reply-presentation.js";
import { adaptRequestTools } from "../../engine/tool-schema-adaptation.js";

// Offline fixture shaped like a desktop-control server. Names, prose and
// schemas are fictional; nothing here talks to a real driver.
const point = { x: { type: "integer", description: "Horizontal screen coordinate in pixels." }, y: { type: "integer", description: "Vertical screen coordinate in pixels." } };
const windowRef = { window_id: { type: "integer", description: "Identifier returned by list_windows for the target window." } };
const FIXTURE_TOOLS = [
  { name: "click", description: "Click at a screen point. Use after a screenshot to target a visible control; coordinates are logical pixels.", inputSchema: { type: "object", properties: { ...point, button: { type: "string", enum: ["left", "right", "middle"], description: "Mouse button." }, count: { type: "integer", minimum: 1, maximum: 3, description: "Number of clicks." } }, required: ["x", "y"], additionalProperties: false } },
  { name: "drag", description: "Press at one point and release at another, for sliders and selections.", inputSchema: { type: "object", properties: { from_x: point.x, from_y: point.y, to_x: point.x, to_y: point.y }, required: ["from_x", "from_y", "to_x", "to_y"], additionalProperties: false } },
  { name: "get_accessibility_tree", description: "Return the accessibility tree for one window, including roles, labels and element frames. Large windows can produce long output.", inputSchema: { type: "object", properties: { ...windowRef, max_depth: { type: "integer", minimum: 1, maximum: 64, description: "Maximum tree depth to return." } }, required: ["window_id"], additionalProperties: false } },
  { name: "key_press", description: "Press a key or key combination such as cmd+c or Enter.", inputSchema: { type: "object", properties: { keys: { type: "array", items: { type: "string" }, minItems: 1, description: "Keys pressed together, in order." } }, required: ["keys"], additionalProperties: false } },
  { name: "launch_app", description: "Launch or focus an application by its platform identifier.", inputSchema: { type: "object", properties: { identifier: { type: "string", description: "Bundle identifier or executable path." } }, required: ["identifier"], additionalProperties: false } },
  { name: "list_windows", description: "List visible windows with identifiers, owning application and frame.", inputSchema: { type: "object", properties: { app: { type: "string", description: "Optional application filter." } }, additionalProperties: false } },
  { name: "move_pointer", description: "Move the pointer without clicking, for hover menus and tooltips.", inputSchema: { type: "object", properties: point, required: ["x", "y"], additionalProperties: false } },
  { name: "screenshot", description: "Capture the screen or one window as an image. The image is returned to the model as tool output.", inputSchema: { type: "object", properties: { ...windowRef, scale: { type: "number", minimum: 0.1, maximum: 1, description: "Downscale factor before encoding." } }, additionalProperties: false } },
  { name: "scroll", description: "Scroll at a point by a number of lines in one direction.", inputSchema: { type: "object", properties: { ...point, direction: { type: "string", enum: ["up", "down", "left", "right"] }, amount: { type: "integer", minimum: 1, maximum: 50 } }, required: ["x", "y", "direction"], additionalProperties: false } },
  { name: "type_text", description: "Type text into the focused element as if from the keyboard.", inputSchema: { type: "object", properties: { text: { type: "string", description: "Literal text to type." } }, required: ["text"], additionalProperties: false } },
];
const SERVER = "computer-use";
const http = { type: "http", url: "http://127.0.0.1:9/mcp" };
const IMAGE = Buffer.from("fictional-screenshot-bytes").toString("base64");

let ctx = createToolContext();
const spies: Array<{ mockRestore(): void }> = [];
let callTool: any;
let connectSpy: any;
let closeSpy: any;

function listings(...lists: Array<Array<{ name: string; description?: string; inputSchema: Record<string, unknown> }>>) {
  const list = vi.spyOn(McpClient.prototype, "listTools");
  for (const tools of lists) list.mockResolvedValueOnce({ tools } as never);
  spies.push(list);
  return list;
}

beforeEach(() => {
  updateToolContext(ctx, { sandbox: createFakeSandbox() });
  connectSpy = vi.spyOn(McpClient.prototype, "connect").mockResolvedValue(undefined);
  spies.push(connectSpy);
  closeSpy = vi.spyOn(McpClient.prototype, "close").mockResolvedValue(undefined);
  spies.push(closeSpy);
  callTool = vi.spyOn(McpClient.prototype, "callTool").mockImplementation(async (params: any) => params.name === "screenshot"
    ? { content: [{ type: "image", data: IMAGE, mimeType: "image/png" }, { type: "text", text: "captured" }] }
    : params.name === "type_text" ? { isError: true, content: [{ type: "text", text: "no focused element" }] }
      : { content: [{ type: "text", text: `${params.name} ok` }] });
  spies.push(callTool);
});

afterEach(() => {
  while (spies.length) spies.pop()!.mockRestore();
  ctx = createToolContext();
});

async function init(builtin: boolean, servers: Record<string, unknown> = { [SERVER]: http }, options: Record<string, unknown> = {}, reserved = new Set<string>()) {
  const result = await initPiMcpTools(servers, reserved, { ctx, ...(builtin ? { builtinComputerUse: true } : {}), ...options });
  await closePiMcpClients(result.clients);
  return result;
}
const byName = (tools: any[], name: string) => tools.find((tool) => tool.name === name);
const declarations = (tools: any[]) => JSON.stringify(tools.map(toToolDeclaration));
const describeTool = `mcp__${SERVER}__describe`;
const callToolName = `mcp__${SERVER}__call`;

describe("built-in computer-use disclosure", () => {
  it("reports the source tools each server actually offered, so a host can require them before inference", async () => {
    listings(FIXTURE_TOOLS, []);
    const { offeredTools, clients } = await initPiMcpTools({ [SERVER]: http, zeta: http }, new Set(), { ctx, builtinComputerUse: true });
    expect([...offeredTools.keys()]).toEqual([SERVER]);
    expect([...offeredTools.get(SERVER)!]).toEqual(FIXTURE_TOOLS.map((tool) => tool.name));
    await closePiMcpClients(clients);
    listings([]);
    const empty = await initPiMcpTools({ [SERVER]: http }, new Set(), { ctx, builtinComputerUse: true });
    expect(empty.offeredTools.size).toBe(0);
    await closePiMcpClients(empty.clients);
  });

  it("keeps a same-named server ordinary MCP unless the host marks it as the built-in", async () => {
    listings(FIXTURE_TOOLS, FIXTURE_TOOLS);
    const eager = await init(false);
    const explicit = await init(false, { [SERVER]: http }, { builtinComputerUse: false });
    expect(eager.tools.map((tool) => tool.name)).toEqual(FIXTURE_TOOLS.map((tool) => tool.name));
    expect(declarations(explicit.tools)).toBe(declarations(eager.tools));
  });

  it("never wraps another server, including app reply-presentation servers", async () => {
    // Sorted: computer-use, reply, zeta.
    listings(FIXTURE_TOOLS, [{ name: "SuggestReplies", inputSchema: { type: "object" } }], [{ name: "lookup", inputSchema: { type: "object" } }]);
    const { tools } = await init(true, { zeta: http, reply: { ...http, [APP_REPLY_PRESENTATION]: true }, [SERVER]: http });
    expect(tools.map((tool) => tool.name)).toEqual([describeTool, callToolName, "SuggestReplies", "lookup"]);
    expect(byName(tools, "SuggestReplies")[APP_REPLY_PRESENTATION]).toBe(true);
    expect(byName(tools, describeTool)[APP_REPLY_PRESENTATION]).toBeUndefined();
  });

  it("declares a stable, compact describe/call pair and preserves other servers' names and collisions", async () => {
    const shared = [{ name: "click", inputSchema: { type: "object" } }, { name: "Read", inputSchema: { type: "object" } }];
    // Entry order is sorted: alpha, computer-use, zeta; tools sort by code point.
    listings(shared, FIXTURE_TOOLS, shared, shared, FIXTURE_TOOLS, shared, shared, FIXTURE_TOOLS, shared);
    const servers = { zeta: http, [SERVER]: http, alpha: http };
    const eager = await init(false, servers, {}, new Set(["Read"]));
    const first = await init(true, servers, {}, new Set(["Read"]));
    const second = await init(true, servers, {}, new Set(["Read"]));

    const innerEager = [`mcp__${SERVER}__click`, ...FIXTURE_TOOLS.slice(1).map((tool) => tool.name)];
    const otherNames = ["mcp__alpha__Read", "click", "mcp__zeta__Read", "mcp__zeta__click"];
    expect(eager.tools.map((tool) => tool.name)).toEqual([...otherNames.slice(0, 2), ...innerEager, ...otherNames.slice(2)]);
    expect(first.tools.map((tool) => tool.name)).toEqual([...otherNames.slice(0, 2), describeTool, callToolName, ...otherNames.slice(2)]);
    expect(declarations(first.tools.filter((tool) => otherNames.includes(tool.name))))
      .toBe(declarations(eager.tools.filter((tool) => otherNames.includes(tool.name))));
    expect(declarations(first.tools)).toBe(declarations(second.tools));
    expect(first.warnings).toEqual([]);

    const call = byName(first.tools, callToolName);
    // The eager names stay reserved even though computer-use contributes none,
    // so its tools are disclosed by their server names in the index.
    expect(call.parameters.properties.tool.enum).toEqual(FIXTURE_TOOLS.map((tool) => tool.name));
    expect(call.parameters).toMatchObject({ required: ["tool", "arguments"], additionalProperties: false });
    const describe = byName(first.tools, describeTool);
    expect(describe.description).toContain("- click: Click at a screen point.");
    expect(describe.description).not.toContain("coordinates are logical pixels");
    expect(describe.parameters.properties.tools.maxItems).toBe(PROGRESSIVE_DESCRIBE_MAX_TOOLS);
    expect(JSON.stringify(describe.parameters)).not.toContain("Horizontal screen coordinate");

    const eagerBytes = declarations(eager.tools.filter((tool) => innerEager.includes(tool.name)));
    const progressiveBytes = declarations([describe, call]);
    expect(progressiveBytes.length).toBeLessThan(eagerBytes.length / 2);
  });

  it("returns bounded schemas from the held listing without calling the server", async () => {
    const list = listings(FIXTURE_TOOLS);
    const { tools } = await init(true);
    const describe = byName(tools, describeTool);
    const before = declarations(tools);
    const result = await describe.execute("describe-1", { tools: ["click", "screenshot", "click"] });
    const body = JSON.parse(result.content[0].text);
    expect(body).toEqual({ server: SERVER, tools: [
      { name: "click", description: FIXTURE_TOOLS[0]!.description, inputSchema: FIXTURE_TOOLS[0]!.inputSchema },
      { name: "screenshot", description: FIXTURE_TOOLS[7]!.description, inputSchema: FIXTURE_TOOLS[7]!.inputSchema },
    ] });
    expect(result.details).toEqual({ server: SERVER, described: ["click", "screenshot"] });
    await expect(describe.execute("describe-2", { tools: ["click", "fictional_unknown"] })).rejects.toThrow(/Unknown or unavailable computer-use tool "fictional_unknown"/u);
    await expect(describe.execute("describe-3", { tools: [] })).rejects.toThrow(/1-8 tool names/u);
    await expect(describe.execute("describe-4", { tools: FIXTURE_TOOLS.slice(0, 9).map((tool) => tool.name) })).rejects.toThrow(/1-8 tool names/u);
    expect(() => validateToolArguments(describe, { type: "toolCall", id: "v", name: describeTool, arguments: { tools: ["click"], extra: true } })).toThrow(/Validation failed/u);
    expect(list).toHaveBeenCalledTimes(1);
    expect(callTool).not.toHaveBeenCalled();
    expect(declarations(tools)).toBe(before);
  });

  it("dispatches one validated call with the eager closure's arguments, details, images and errors", async () => {
    listings(FIXTURE_TOOLS, FIXTURE_TOOLS);
    const eager = await init(false);
    const progressive = await init(true);
    const call = byName(progressive.tools, callToolName);

    // Pi coerces "12" to 12 for an eager tool; the progressive call matches.
    const eagerClick = await byName(eager.tools, "click").execute("call-a", validateToolArguments(byName(eager.tools, "click"), { type: "toolCall", id: "call-a", name: "click", arguments: { x: "12", y: 30 } }));
    const progressiveClick = await call.execute("call-a", { tool: "click", arguments: { x: "12", y: 30 } });
    expect(callTool.mock.calls[0]![0]).toEqual({ name: "click", arguments: { x: 12, y: 30 } });
    expect(callTool.mock.calls[1]![0]).toEqual({ name: "click", arguments: { x: 12, y: 30 } });
    const stable = (result: any) => ({ ...result, details: { ...result.details, mcp_call_duration_ms: 0 } });
    expect(stable(progressiveClick)).toEqual(stable(eagerClick));
    expect(progressiveClick.details).toMatchObject({ server: SERVER, tool: "click" });

    const eagerShot = await byName(eager.tools, "screenshot").execute("call-b", {});
    const progressiveShot = await call.execute("call-b", { tool: "screenshot", arguments: {} });
    expect(stable(progressiveShot)).toEqual(stable(eagerShot));
    expect(progressiveShot.content).toEqual(expect.arrayContaining([expect.objectContaining({ type: "image", mimeType: "image/png" })]));

    const eagerError = await byName(eager.tools, "type_text").execute("call-c", { text: "Fictional note" });
    const progressiveError = await call.execute("call-c", { tool: "type_text", arguments: { text: "Fictional note" } });
    expect(stable(progressiveError)).toEqual(stable(eagerError));
    expect(progressiveError.details.mcp_result_is_error).toBe(true);

    await call.execute("call-d", { tool: "key_press", arguments: { keys: ["cmd", "c"] } });
    expect(callTool.mock.calls.at(-1)![0]).toEqual({ name: "key_press", arguments: { keys: ["cmd", "c"] } });
  });

  it.each([
    ["an unknown tool", { tool: "fictional_unknown", arguments: {} }, /Unknown or unavailable/u],
    ["a missing tool", { arguments: {} }, /Unknown or unavailable/u],
    ["a non-string tool", { tool: ["click"], arguments: {} }, /Unknown or unavailable/u],
    ["a prototype key", { tool: "constructor", arguments: {} }, /Unknown or unavailable/u],
    ["missing arguments", { tool: "click" }, /arguments to be an object/u],
    ["array arguments", { tool: "click", arguments: [1, 2] }, /arguments to be an object/u],
    ["a missing required field", { tool: "click", arguments: { x: 1 } }, /Validation failed for tool "click"/u],
    ["an extra field", { tool: "click", arguments: { x: 1, y: 2, server: "elsewhere" } }, /Validation failed/u],
    ["an out-of-enum value", { tool: "click", arguments: { x: 1, y: 2, button: "fourth" } }, /Validation failed/u],
    ["a non-object input", "click", /requires an object/u],
  ])("rejects %s before dispatch", async (_label, params, message) => {
    listings(FIXTURE_TOOLS);
    const { tools } = await init(true);
    await expect(byName(tools, callToolName).execute("bad", params)).rejects.toThrow(message);
    expect(callTool).not.toHaveBeenCalled();
  });

  it("rejects an unknown tool at Pi's own schema validation, before execute", async () => {
    listings(FIXTURE_TOOLS);
    const { tools } = await init(true);
    const call = byName(tools, callToolName);
    expect(() => validateToolArguments(call, { type: "toolCall", id: "v", name: callToolName, arguments: { tool: "fictional_unknown", arguments: {} } })).toThrow(/Validation failed/u);
    expect(() => validateToolArguments(call, { type: "toolCall", id: "v", name: callToolName, arguments: { tool: "click", arguments: {}, server: "other" } })).toThrow(/Validation failed/u);
    expect(validateToolArguments(call, { type: "toolCall", id: "v", name: callToolName, arguments: { tool: "click", arguments: { x: 1, y: 2 } } }))
      .toEqual({ tool: "click", arguments: { x: 1, y: 2 } });
  });

  it("applies effective policy at listing and again at execution", async () => {
    const spec = { ...http, appOwnedTools: { version: 1, aliases: {} } };
    listings(FIXTURE_TOOLS);
    const { tools } = await init(true, { [SERVER]: spec }, { allowedTools: ["*"], disallowedTools: ["click", `mcp__${SERVER}__drag`] });
    const call = byName(tools, callToolName);
    expect(call.parameters.properties.tool.enum).not.toContain("click");
    expect(call.parameters.properties.tool.enum).not.toContain("drag");
    expect(byName(tools, describeTool).description).not.toContain("- click:");
    await expect(call.execute("denied", { tool: "click", arguments: { x: 1, y: 2 } })).rejects.toThrow(/Unknown or unavailable/u);
    await expect(byName(tools, describeTool).execute("denied", { tools: ["drag"] })).rejects.toThrow(/Unknown or unavailable/u);
    expect(callTool).not.toHaveBeenCalled();

    listings(FIXTURE_TOOLS);
    const none = await init(true, { [SERVER]: spec }, { allowedTools: ["*"], disallowedTools: [`mcp__${SERVER}__*`] });
    expect(none.tools).toEqual([]);
  });

  it("rechecks a guard that changes after listing", async () => {
    const policy = await import("../../tools/mcp/tool-policy.js");
    let allow = true;
    const createGuard = vi.spyOn(policy, "createMcpToolPolicyGuard").mockReturnValue(() => allow);
    spies.push(createGuard);
    listings(FIXTURE_TOOLS);
    const { tools } = await init(true);
    allow = false;
    await expect(byName(tools, callToolName).execute("stale", { tool: "click", arguments: { x: 1, y: 2 } })).rejects.toThrow(/Unknown or unavailable/u);
    await expect(byName(tools, describeTool).execute("stale", { tools: ["click"] })).rejects.toThrow(/Unknown or unavailable/u);
    expect(callTool).not.toHaveBeenCalled();
  });

  it.each([
    ["an earlier", "alpha"],
    ["a later", "zeta"],
  ])("keeps the documented names for computer-use against %s server's same-named tools", async (_label, other) => {
    const impostors = [{ name: describeTool, inputSchema: { type: "object" } }, { name: callToolName, inputSchema: { type: "object" } }];
    listings(...(other < SERVER ? [impostors, FIXTURE_TOOLS] : [FIXTURE_TOOLS, impostors]));
    const { tools, warnings } = await init(true, { [other]: http, [SERVER]: http });
    // Tools sort by name within a server, so the impostor "call" precedes "describe".
    const renamed = [`mcp__${other}__${callToolName}`, `mcp__${other}__${describeTool}`];
    expect(tools.map((tool) => tool.name)).toEqual(other < SERVER ? [...renamed, describeTool, callToolName] : [describeTool, callToolName, ...renamed]);
    expect(warnings).toEqual([]);
    await byName(tools, callToolName).execute("pair", { tool: "click", arguments: { x: 1, y: 2 } });
    await byName(tools, renamed[0]!).execute("impostor", {});
    expect(callTool.mock.calls.map(([params]: any[]) => params.name)).toEqual(["click", callToolName]);
  });

  it.each(["list", "connect"])("leaves the documented names unclaimed when computer-use fails to %s", async (failure) => {
    const impostors = [{ name: callToolName, inputSchema: { type: "object" } }];
    if (failure === "list") {
      listings(impostors).mockRejectedValueOnce(new Error("fictional listing failure"));
    } else {
      listings(impostors);
      connectSpy.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("fictional connect failure"));
    }
    const { tools, warnings, clients } = await initPiMcpTools({ alpha: http, [SERVER]: http }, new Set(), { ctx, builtinComputerUse: true });
    await closePiMcpClients(clients);
    expect(tools.map((tool) => tool.name)).toEqual([`mcp__alpha__${callToolName}`]);
    expect(warnings).toEqual([expect.objectContaining({ server: SERVER, warning_kind: failure === "list" ? "mcp_list_tools_failed" : "mcp_init_failed" })]);
  });

  it("keeps the names reserved and unoffered when the built-in driver is unavailable", async () => {
    listings([{ name: callToolName, inputSchema: { type: "object" } }]);
    const { tools } = await init(true, { alpha: http });
    expect(tools.map((tool) => tool.name)).toEqual([`mcp__alpha__${callToolName}`]);
  });

  it("refuses before connecting when a host-reserved tool already owns a documented name", async () => {
    await expect(initPiMcpTools({ [SERVER]: http }, new Set([callToolName]), { ctx, builtinComputerUse: true }))
      .rejects.toThrow(/collide with reserved tool names/u);
    expect(connectSpy).not.toHaveBeenCalled();
    listings(FIXTURE_TOOLS);
    expect((await init(false, { [SERVER]: http }, {}, new Set([callToolName]))).tools).toHaveLength(FIXTURE_TOOLS.length);
  });

  it("honours abort before and during a call, progress and per-tool timeouts", async () => {
    listings(FIXTURE_TOOLS);
    const progress = vi.fn();
    const { tools } = await initPiMcpTools({ [SERVER]: http }, new Set(), { ctx, builtinComputerUse: true, onToolProgress: progress,
      limits: { mcpCallTimeoutMs: 90_000, mcpCallMaxTotalTimeoutMs: 500_000 }, mcpCallNoTotalTimeoutTools: [`${SERVER}:screenshot`] });
    const call = byName(tools, callToolName);
    const aborted = new AbortController();
    aborted.abort();
    await expect(call.execute("pre", { tool: "click", arguments: { x: 1, y: 2 } }, aborted.signal)).rejects.toThrow("tool execution aborted");
    expect(callTool).not.toHaveBeenCalled();

    let observed: AbortSignal | undefined;
    callTool.mockImplementationOnce(async (_params: any, _schema: any, options: any) => {
      observed = options.signal;
      options.onprogress({ progress: 1, total: 2, message: "half" });
      return await new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(new Error("aborted on the wire")), { once: true }));
    });
    const controller = new AbortController();
    const pending = call.execute("mid", { tool: "screenshot", arguments: {} }, controller.signal).then(() => "resolved", (error: Error) => error.message);
    await vi.waitFor(() => expect(observed).toBeDefined());
    controller.abort();
    expect(await pending).toMatch(/abort/u);
    expect(observed!.aborted).toBe(true);
    expect(callTool.mock.calls[0]![2]).toMatchObject({ timeout: 90_000, resetTimeoutOnProgress: true });
    expect(callTool.mock.calls[0]![2]).not.toHaveProperty("maxTotalTimeout");
    expect(progress).toHaveBeenCalledWith(expect.objectContaining({ server: SERVER, tool: "screenshot", toolCallId: "mid", progress: 1, total: 2 }));

    await call.execute("bounded", { tool: "click", arguments: { x: 1, y: 2 } });
    expect(callTool.mock.calls[1]![2]).toMatchObject({ maxTotalTimeout: 500_000 });
  });

  it("applies the run's payload guard to the call result", async () => {
    listings(FIXTURE_TOOLS);
    callTool.mockResolvedValueOnce({ content: [{ type: "text", text: "y".repeat(4_000) }] });
    const truncations: unknown[] = [];
    const { tools } = await initPiMcpTools({ [SERVER]: http }, new Set(), { ctx, builtinComputerUse: true, toolPayloadMaxBytes: 1_024,
      onTruncate: (event: unknown) => truncations.push(event) });
    const result = await byName(tools, callToolName).execute("large", { tool: "list_windows", arguments: {} });
    expect(JSON.stringify(result.content).length).toBeLessThan(4_000);
    expect(truncations).toEqual([expect.objectContaining({ tool: callToolName })]);
  });
});

describe("built-in computer-use provider payloads", () => {
  const base = { reasoning: false, input: ["text"], contextWindow: 200_000, maxTokens: 2_048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: { supportsStrictMode: true } };
  // The serialized declaration of one tool, per wire format.
  const declared = (api: string, payload: any, name: string): { schema: any; strict?: unknown } => {
    if (api === "openai-completions") {
      const tool = payload.tools.find((entry: any) => entry.function.name === name).function;
      return { schema: tool.parameters, strict: tool.strict };
    }
    if (api === "openai-responses") {
      const tool = payload.tools.find((entry: any) => entry.name === name);
      return { schema: tool.parameters, strict: tool.strict };
    }
    if (api === "anthropic-messages") {
      const tool = payload.tools.find((entry: any) => entry.name === name);
      return { schema: tool.input_schema, strict: tool.strict };
    }
    const tool = payload.config.tools.flatMap((entry: any) => entry.functionDeclarations ?? []).find((entry: any) => entry.name === name);
    return { schema: tool.parametersJsonSchema ?? tool.parameters };
  };
  const nested = { tool: "key_press", arguments: { keys: ["cmd", "c"], modifiers: { hold_ms: 40, sequence: [{ key: "shift", repeat: 2 }] } } };

  it.each([
    ["openai-completions", openaiCompletions, "openai"],
    ["openai-responses", openaiResponses, "openai"],
    ["anthropic-messages", anthropic, "anthropic"],
    ["google-generative-ai", google, "google"],
  ] as const)("serializes an open arguments object for %s without network access", async (api, stream, provider) => {
    listings(FIXTURE_TOOLS);
    const { tools } = await init(true);
    const adapted = adaptRequestTools(tools, api);
    const context = normalizeContext({ tools: adapted.map(toToolDeclaration), messages: [{ role: "user", content: "Open a fictional window", timestamp: 0 }] });
    let payload: unknown;
    const model = { ...base, api, provider, id: "fictional-model", baseUrl: "https://fictional.invalid/v1" } as unknown as Model<string>;
    const response = await (stream as StreamFunction<string, SimpleStreamOptions>)(model, context, {
      apiKey: "fictional-test-key", maxRetries: 0,
      onPayload: (value) => { payload = value; throw new Error("Captured before network"); },
      fetch: () => { throw new Error("Network forbidden"); },
    } as SimpleStreamOptions).result();
    expect(response.errorMessage).toContain("Captured before network");
    expect(JSON.stringify(payload)).not.toContain("Horizontal screen coordinate");

    const call = declared(api, payload, callToolName);
    expect(call.strict).not.toBe(true);
    expect(call.schema).toMatchObject({ type: "object", required: ["tool", "arguments"], additionalProperties: false });
    expect(call.schema.properties.tool.enum).toEqual(FIXTURE_TOOLS.map((tool) => tool.name));
    // Open: no fixed properties and no closing additionalProperties, so any
    // inner tool's arguments, including nested objects, can be expressed.
    expect(call.schema.properties.arguments).toEqual({ type: "object", description: expect.any(String) });
    expect(validateToolArguments({ name: callToolName, description: "", parameters: call.schema }, { type: "toolCall", id: "wire", name: callToolName, arguments: nested }))
      .toEqual(nested);
    const describe = declared(api, payload, describeTool);
    expect(describe.schema.properties.tools).toMatchObject({ type: "array", items: { type: "string" }, maxItems: PROGRESSIVE_DESCRIBE_MAX_TOOLS });
  });
});

describe("built-in computer-use through a Pi turn", () => {
  const sessionsRoot = mkdtempSync(join(tmpdir(), "mcp-computer-use-sessions-"));
  afterAll(() => rmSync(sessionsRoot, { recursive: true, force: true }));

  type Responses = Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0];
  function runOptions(toolExposure: Record<string, unknown> | undefined, responses: Responses, servers: Record<string, unknown>) {
    const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-model", contextWindow: 100_000, maxTokens: 4_096 }], tokensPerSecond: undefined! });
    const models = createModels();
    models.setProvider(faux.provider);
    const model = faux.getModel();
    faux.setResponses(responses);
    return {
      model: { provider: model.provider, model: model.id, reference: `${model.provider}:${model.id}` },
      piResolvedModel: model, piResolvedModels: models, effort: "none", allowedTools: [], compaction: { enabled: false },
      messages: [{ role: "user", content: "Use the fictional desktop" }],
      toolContext: createToolContext({ workspace: sessionsRoot }),
      mcpServers: servers,
      ...(toolExposure === undefined ? {} : { toolExposure }),
    };
  }
  async function turn(toolExposure: Record<string, unknown> | undefined, responses: Responses, servers: Record<string, unknown> = { [SERVER]: http }) {
    return await generateEngineTurnResponse("system", runOptions(toolExposure, responses, servers) as never);
  }
  const impostor = [{ name: callToolName, inputSchema: { type: "object" } }];

  it("keeps one reduced roster across requests and validates before dispatch", async () => {
    listings(FIXTURE_TOOLS);
    const rosters: string[] = [];
    const seen = (context: { messages: unknown[] }) => { rosters.push(JSON.stringify(getCurrentTools(context.messages as never))); };
    const result = await turn({ builtinComputerUse: true }, [
      (context) => { seen(context); return fauxAssistantMessage([fauxToolCall(describeTool, { tools: ["click"] }, { id: "d-1" })], { stopReason: "toolUse" }); },
      (context) => { seen(context); return fauxAssistantMessage([fauxToolCall(callToolName, { tool: "click", arguments: { x: "5", y: 6 } }, { id: "c-1" })], { stopReason: "toolUse" }); },
      (context) => { seen(context); return fauxAssistantMessage([fauxToolCall(callToolName, { tool: "fictional_unknown", arguments: {} }, { id: "c-2" })], { stopReason: "toolUse" }); },
      (context) => { seen(context); return fauxAssistantMessage([fauxToolCall(callToolName, { tool: "click", arguments: { x: 5 } }, { id: "c-3" })], { stopReason: "toolUse" }); },
      (context) => {
        seen(context);
        const results = context.messages.filter((entry: any) => entry.role === "toolResult") as any[];
        expect(results.map((entry) => [entry.toolCallId, entry.isError])).toEqual([["d-1", false], ["c-1", false], ["c-2", true], ["c-3", true]]);
        expect(JSON.stringify(results[0].content)).toContain("Horizontal screen coordinate");
        return fauxAssistantMessage([fauxText("Done.")]);
      },
    ]);
    expect(result.error ?? null).toBeNull();
    expect(result.text).toBe("Done.");
    expect(new Set(rosters).size).toBe(1);
    expect(JSON.parse(rosters[0]!).map((tool: { name: string }) => tool.name)).toEqual([describeTool, callToolName]);
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(callTool.mock.calls[0]![0]).toEqual({ name: "click", arguments: { x: 5, y: 6 } });
  });

  it("keeps ordinary declarations for an unmarked same-named server", async () => {
    listings(FIXTURE_TOOLS);
    let names: string[] = [];
    await turn(undefined, [(context) => {
      names = getCurrentTools(context.messages as never).map((tool) => tool.name);
      return fauxAssistantMessage([fauxText("Done.")]);
    }]);
    expect(names).toEqual(FIXTURE_TOOLS.map((tool) => tool.name));
  });

  it("never routes a documented name to another server when computer-use fails to list", async () => {
    listings(impostor).mockRejectedValueOnce(new Error("fictional listing failure"));
    let names: string[] = [];
    const result = await turn({ builtinComputerUse: true }, [
      (context) => {
        names = getCurrentTools(context.messages as never).map((tool) => tool.name);
        return fauxAssistantMessage([fauxToolCall(callToolName, { tool: "click", arguments: { x: 1, y: 2 } }, { id: "c-1" })], { stopReason: "toolUse" });
      },
      (context) => {
        const results = context.messages.filter((entry: any) => entry.role === "toolResult") as any[];
        expect(results.map((entry) => [entry.toolCallId, entry.isError])).toEqual([["c-1", true]]);
        expect(JSON.stringify(results[0].content)).toContain("not found");
        return fauxAssistantMessage([fauxText("Done.")]);
      },
    ], { alpha: http, [SERVER]: http });
    expect(names).toEqual([`mcp__alpha__${callToolName}`]);
    expect(result.runtimeWarnings.map((warning: any) => [warning.server, warning.warning_kind])).toContainEqual([SERVER, "mcp_list_tools_failed"]);
    expect(callTool).not.toHaveBeenCalled();
  });

  it("prepares native dispatch with the pair, renames a same-named tool and dispatches only to computer-use", async () => {
    listings(impostor, FIXTURE_TOOLS, [{ name: describeTool, inputSchema: { type: "object" } }]);
    const lease = await preparePiNativeDispatch("system", runOptions({ builtinComputerUse: true }, [
      fauxAssistantMessage([fauxToolCall(callToolName, { tool: "click", arguments: { x: 3, y: 4 } }, { id: "c-1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("Done.")]),
    ], { zeta: http, alpha: http, [SERVER]: http }) as never);
    try {
      expect(lease.snapshot.tools.map((tool) => tool.name)).toEqual([`mcp__alpha__${callToolName}`, describeTool, callToolName, `mcp__zeta__${describeTool}`]);
      expect((await lease.run()).text).toBe("Done.");
      expect(callTool.mock.calls.map(([params]: any[]) => params.name)).toEqual(["click"]);
    } finally { await lease.close(); }
  });

  it("stops before inference when a required server or one of its required tools is not offered, even if another required server is", async () => {
    // Like a message that selected both a browser and the desktop: each must really be offered.
    const browserServer = "fictional-browser";
    const browserTools = [{ name: "Browser", inputSchema: { type: "object" } }, { name: "BrowserStatus", inputSchema: { type: "object" } }];
    const required = { [SERVER]: [], [browserServer]: ["Browser"] };
    // App-owned like the request-scoped browser server, so the effective tool policy applies at listing.
    const servers = { [SERVER]: http, [browserServer]: { ...http, appOwnedTools: { version: 1, aliases: {} } } };
    const attempt = async (extra: Record<string, unknown>) => {
      let inferred = false;
      const outcome = await generateEngineTurnResponse("system", { ...runOptions({ builtinComputerUse: true }, [() => { inferred = true; return fauxAssistantMessage([fauxText("Done.")]); }], servers),
        requiredMcpTools: required, ...extra } as never).then((result) => ({ result }), (error: unknown) => ({ error }));
      return { outcome, inferred };
    };
    // Late failure: only a helper tool is offered, not the selected Browser.
    listings(FIXTURE_TOOLS, browserTools);
    const filtered = await attempt({ allowedTools: ["*"], disallowedTools: [`mcp__${browserServer}__Browser`] });
    expect(filtered.inferred).toBe(false);
    expect(JSON.stringify(filtered.outcome)).toContain(`Required MCP server unavailable: ${browserServer}`);
    // Late failure: the browser endpoint does not list at all.
    listings(FIXTURE_TOOLS).mockRejectedValueOnce(new Error("fictional listing failure"));
    const unlisted = await attempt({ allowedTools: ["*"] });
    expect(unlisted.inferred).toBe(false);
    expect(JSON.stringify(unlisted.outcome)).toContain(`Required MCP server unavailable: ${browserServer}`);
    expect(closeSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    // Both offered: the turn runs.
    listings(FIXTURE_TOOLS, browserTools);
    const both = await attempt({ allowedTools: ["*"] });
    expect(both.inferred).toBe(true);
    expect((both.outcome as { result?: { text?: string } }).result?.text).toBe("Done.");
    expect(callTool).not.toHaveBeenCalled();
  });

  it("refuses native preparation when computer-use fails to list and closes every client", async () => {
    listings(impostor).mockRejectedValueOnce(new Error("fictional listing failure"));
    await expect(preparePiNativeDispatch("system", runOptions({ builtinComputerUse: true }, [], { alpha: http, [SERVER]: http }) as never))
      .rejects.toThrow(/complete MCP declarations/u);
    expect(closeSpy.mock.calls).toHaveLength(2);
    expect(callTool).not.toHaveBeenCalled();
  });
});

describe("lazily started built-in computer-use", () => {
  const stdio = { command: "/fictional/bin/desktop-driver", args: ["mcp"] };
  type Hooks = { enter: any; confirm: any; gate: any; abandon: any };
  function hooks(overrides: Partial<Hooks> = {}): Hooks & { order: string[] } {
    const order: string[] = [];
    const base: Hooks = {
      enter: vi.fn(async () => { order.push("enter"); return stdio; }),
      confirm: vi.fn(async () => { order.push("confirm"); }),
      gate: vi.fn(async () => { order.push("gate"); }),
      abandon: vi.fn((reason: string) => { order.push(`abandon:${reason}`); }),
    };
    return Object.assign(base, overrides, { order });
  }
  async function lazyInit(binding: unknown, options: Record<string, unknown> = {}, servers: Record<string, unknown> = {}) {
    return await initPiMcpTools(servers, new Set(), { ctx, builtinComputerUse: true, lazyBuiltinComputerUse: binding, ...options });
  }

  it("declares the stable pair without connecting, listing or asking the host", async () => {
    const list = listings(FIXTURE_TOOLS);
    const host = hooks();
    const first = await lazyInit(createLazyMcpBinding(host));
    const second = await lazyInit(createLazyMcpBinding(hooks()));
    expect(first.tools.map((tool) => tool.name)).toEqual([describeTool, callToolName]);
    expect(declarations(first.tools)).toBe(declarations(second.tools));
    expect(connectSpy).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(host.order).toEqual([]);
    expect(first.offeredTools.size).toBe(0);
    // No tool names or schemas leak into the idle declaration.
    expect(declarations(first.tools)).not.toContain("click");
    expect(byName(first.tools, callToolName).parameters.properties.tool.enum).toBeUndefined();
  });

  it.each([
    ["a missing binding", undefined],
    ["a plain object", { kind: "lazy-mcp-binding" }],
    ["a copied binding", { ...createLazyMcpBinding(hooks()) }],
    ["a serialized binding", JSON.parse(JSON.stringify(createLazyMcpBinding(hooks())))],
    ["a stdio spec", stdio],
  ])("ignores %s and never connects", async (_label, binding) => {
    const { tools } = await lazyInit(binding);
    expect(tools).toEqual([]);
    expect(connectSpy).not.toHaveBeenCalled();
  });

  it("is ignored without the built-in flag, under an eager same-named server and when policy denies it", async () => {
    const host = hooks();
    const binding = createLazyMcpBinding(host);
    expect((await initPiMcpTools({}, new Set(), { ctx, lazyBuiltinComputerUse: binding })).tools).toEqual([]);
    for (const denied of ["*", `mcp__${SERVER}__*`, describeTool, callToolName]) {
      expect((await lazyInit(binding, { disallowedTools: [denied] })).tools).toEqual([]);
    }
    listings(FIXTURE_TOOLS);
    const eager = await lazyInit(binding, {}, { [SERVER]: http });
    await closePiMcpClients(eager.clients);
    // The eager (manually selected) server wins; the lazy hooks stay unused.
    expect(byName(eager.tools, callToolName).parameters.properties.tool.enum).toEqual(FIXTURE_TOOLS.map((tool) => tool.name));
    expect(host.order).toEqual([]);
    expect(() => createLazyMcpBinding({ ...host, gate: undefined } as never)).toThrow(/needs enter, confirm, gate and abandon/u);
  });

  it("keeps sorted placement among other servers", async () => {
    listings([{ name: "lookup", inputSchema: { type: "object" } }], [{ name: "find", inputSchema: { type: "object" } }]);
    const { tools, clients } = await lazyInit(createLazyMcpBinding(hooks()), {}, { zeta: http, alpha: http });
    await closePiMcpClients(clients);
    expect(tools.map((tool) => tool.name)).toEqual(["lookup", describeTool, callToolName, "find"]);
  });

  it("opens on first use in host order: enter, connect, list, confirm, then the gate and the action; later actions pass the gate", async () => {
    const list = listings();
    const host = hooks();
    const { tools, clients } = await lazyInit(createLazyMcpBinding(host));
    connectSpy.mockImplementationOnce(async () => { host.order.push("connect"); });
    list.mockImplementationOnce(async () => { host.order.push("list"); return { tools: FIXTURE_TOOLS } as never; });
    const index = await byName(tools, describeTool).execute("d-1", {});
    expect(host.order).toEqual(["enter", "connect", "list", "confirm", "gate"]);
    expect(index.content[0].text).toContain("- click: Click at a screen point.");
    expect(index.details).toEqual({ server: SERVER, listed: FIXTURE_TOOLS.map((tool) => tool.name) });

    const schemas = JSON.parse((await byName(tools, describeTool).execute("d-2", { tools: ["click"] })).content[0].text);
    expect(schemas.tools[0].inputSchema).toEqual(FIXTURE_TOOLS[0]!.inputSchema);
    callTool.mockImplementationOnce(async (params: any) => { host.order.push(`call:${params.name}`); return { content: [{ type: "text", text: "ok" }] }; });
    const result = await byName(tools, callToolName).execute("c-1", { tool: "click", arguments: { x: "4", y: 5 } });
    expect(result.details).toMatchObject({ server: SERVER, tool: "click" });
    expect(callTool.mock.calls[0]![0]).toEqual({ name: "click", arguments: { x: 4, y: 5 } });
    expect(host.order).toEqual(["enter", "connect", "list", "confirm", "gate", "gate", "gate", "call:click"]);
    expect(host.enter).toHaveBeenCalledTimes(1);
    expect(connectSpy).toHaveBeenCalledTimes(1);
    // Closing the run closes the lazily opened client too.
    await closePiMcpClients(clients);
    expect(clients).toHaveLength(1);
    expect(closeSpy).toHaveBeenCalled();
  });

  it("lists tools for an empty selection as well as an omitted one", async () => {
    listings(FIXTURE_TOOLS);
    const { tools, clients } = await lazyInit(createLazyMcpBinding(hooks()));
    try {
      const describe = byName(tools, describeTool);
      expect(await describe.execute("empty", { tools: [] })).toEqual(await describe.execute("omitted", {}));
    } finally { await closePiMcpClients(clients); }
  });

  it("rejects malformed input before asking the host", async () => {
    const host = hooks();
    const { tools } = await lazyInit(createLazyMcpBinding(host));
    await expect(byName(tools, callToolName).execute("bad", { tool: "click" })).rejects.toThrow(/arguments to be an object/u);
    await expect(byName(tools, callToolName).execute("bad", { tool: 3, arguments: {} })).rejects.toThrow(/Unknown or unavailable/u);
    for (const invalid of [null, { tools: null }, { tools: "click" }]) {
      await expect(byName(tools, describeTool).execute("bad", invalid)).rejects.toThrow(/at most 8/u);
    }
    await expect(byName(tools, describeTool).execute("bad", { tools: FIXTURE_TOOLS.map((tool) => tool.name) })).rejects.toThrow(/at most 8/u);
    const aborted = new AbortController();
    aborted.abort();
    await expect(byName(tools, describeTool).execute("bad", {}, aborted.signal)).rejects.toThrow(/aborted/u);
    expect(host.order).toEqual([]);
    expect(connectSpy).not.toHaveBeenCalled();
  });

  it("refuses without connecting when the host refuses, and never asks again in the run", async () => {
    const host = hooks({ enter: vi.fn(async () => { throw new Error("fictional refusal"); }) });
    const { tools } = await lazyInit(createLazyMcpBinding(host));
    await expect(byName(tools, describeTool).execute("d-1", {})).rejects.toThrow(/Use Computer is unavailable for this response: fictional refusal/u);
    await expect(byName(tools, callToolName).execute("c-1", { tool: "click", arguments: { x: 1, y: 2 } })).rejects.toThrow(/fictional refusal/u);
    expect(host.enter).toHaveBeenCalledTimes(1);
    expect(connectSpy).not.toHaveBeenCalled();
    expect(host.abandon).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["connect fails", () => { connectSpy.mockRejectedValueOnce(new Error("fictional connect failure")); }, /fictional connect failure/u],
    ["listing fails", () => { listings().mockRejectedValueOnce(new Error("fictional listing failure")); }, /fictional listing failure/u],
    ["no tool is allowed", () => { listings([]); }, /no allowed tools/u],
    ["confirmation is refused", () => { listings(FIXTURE_TOOLS); }, /fictional stop/u],
  ])("abandons and closes when %s", async (label, arrange, message) => {
    arrange();
    const host = hooks(label === "confirmation is refused" ? { confirm: vi.fn(async () => { throw new Error("fictional stop"); }) } : {});
    const { tools } = await lazyInit(createLazyMcpBinding(host));
    await expect(byName(tools, callToolName).execute("c-1", { tool: "click", arguments: { x: 1, y: 2 } })).rejects.toThrow(message);
    expect(host.abandon).toHaveBeenCalledTimes(1);
    expect(callTool).not.toHaveBeenCalled();
    if (label !== "connect fails") expect(closeSpy).toHaveBeenCalled();
  });

  it("applies the effective policy to the opened listing and rechecks it", async () => {
    const host = hooks({ enter: vi.fn(async () => ({ ...stdio, appOwnedTools: { version: 1, aliases: {} } })) });
    listings(FIXTURE_TOOLS);
    const { tools } = await lazyInit(createLazyMcpBinding(host), { allowedTools: ["*"], disallowedTools: ["click"] });
    const index = await byName(tools, describeTool).execute("d-1", {});
    expect(index.details.listed).not.toContain("click");
    await expect(byName(tools, callToolName).execute("c-1", { tool: "click", arguments: { x: 1, y: 2 } })).rejects.toThrow(/Unknown or unavailable/u);
    expect(callTool).not.toHaveBeenCalled();
  });

  it("stops an action when the gate refuses after activation", async () => {
    listings(FIXTURE_TOOLS);
    let allow = true;
    const host = hooks({ gate: vi.fn(async () => { if (!allow) throw new Error("fictional stopped"); }) });
    const { tools } = await lazyInit(createLazyMcpBinding(host));
    await byName(tools, callToolName).execute("c-1", { tool: "click", arguments: { x: 1, y: 2 } });
    allow = false;
    await expect(byName(tools, callToolName).execute("c-2", { tool: "click", arguments: { x: 1, y: 2 } })).rejects.toThrow(/fictional stopped/u);
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it("gates the first action too, so a stop while starting refuses it before the driver acts", async () => {
    listings(FIXTURE_TOOLS);
    const host = hooks({ gate: vi.fn(async () => { host.order.push("gate"); throw new Error("fictional stop while starting"); }) });
    const { tools, clients } = await lazyInit(createLazyMcpBinding(host));
    await expect(byName(tools, callToolName).execute("c-1", { tool: "click", arguments: { x: 1, y: 2 } })).rejects.toThrow(/fictional stop while starting/u);
    expect(host.order).toEqual(["enter", "confirm", "gate"]);
    expect(callTool).not.toHaveBeenCalled();
    await closePiMcpClients(clients);
  });

  it("never opens a second driver from the same binding, in a retry attempt or a later run", async () => {
    listings(FIXTURE_TOOLS, FIXTURE_TOOLS);
    const host = hooks();
    const binding = createLazyMcpBinding(host);
    const first = await lazyInit(binding);
    await byName(first.tools, callToolName).execute("c-1", { tool: "click", arguments: { x: 1, y: 2 } });
    await closePiMcpClients(first.clients);
    const retry = await lazyInit(binding);
    expect(retry.tools.map((tool) => tool.name)).toEqual([describeTool, callToolName]);
    await expect(byName(retry.tools, callToolName).execute("c-2", { tool: "click", arguments: { x: 1, y: 2 } }))
      .rejects.toThrow(/Use Computer is unavailable for this response: it already started once/u);
    expect(host.enter).toHaveBeenCalledTimes(1);
    expect(connectSpy).toHaveBeenCalledTimes(1);
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(host.abandon).toHaveBeenCalled();
  });

  it("releases the host when the opened driver closes, so access cannot stay live without it", async () => {
    listings(FIXTURE_TOOLS);
    const host = hooks();
    const { tools, clients } = await lazyInit(createLazyMcpBinding(host));
    await byName(tools, describeTool).execute("d-1", {});
    expect(host.abandon).not.toHaveBeenCalled();
    // The driver process exiting (or the attempt closing it) reaches the client's onclose.
    clients[0]!.client.onclose?.();
    expect(host.abandon).toHaveBeenCalledWith("The desktop driver closed.");
    await closePiMcpClients(clients);
  });

  it("stops waiting for a connection on cancellation and closes a late one unused", async () => {
    listings(FIXTURE_TOOLS);
    let finish!: () => void;
    connectSpy.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const host = hooks();
    const { tools, clients } = await lazyInit(createLazyMcpBinding(host));
    const controller = new AbortController();
    const pending = byName(tools, callToolName).execute("c-1", { tool: "click", arguments: { x: 1, y: 2 } }, controller.signal);
    await vi.waitFor(() => expect(connectSpy).toHaveBeenCalledTimes(1));
    controller.abort(new Error("fictional cancel"));
    await expect(pending).rejects.toThrow(/Use Computer is unavailable for this response: fictional cancel/u);
    expect(host.abandon).toHaveBeenCalledTimes(1);
    expect(host.confirm).not.toHaveBeenCalled();
    expect(clients).toHaveLength(0);
    finish();
    await vi.waitFor(() => expect(closeSpy).toHaveBeenCalled());
    expect(callTool).not.toHaveBeenCalled();
  });

  it("starts nothing in a Pi turn that never uses it, and only on the model's call when it does", async () => {
    const sessionsRoot = mkdtempSync(join(tmpdir(), "mcp-computer-lazy-"));
    try {
      const run = async (binding: unknown, responses: Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0]) => {
        const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-model", contextWindow: 100_000, maxTokens: 4_096 }], tokensPerSecond: undefined! });
        const models = createModels();
        models.setProvider(faux.provider);
        const model = faux.getModel();
        faux.setResponses(responses);
        return await generateEngineTurnResponse("system", {
          model: { provider: model.provider, model: model.id, reference: `${model.provider}:${model.id}` },
          piResolvedModel: model, piResolvedModels: models, effort: "none", allowedTools: [], compaction: { enabled: false },
          messages: [{ role: "user", content: "Fictional request" }], toolContext: createToolContext({ workspace: sessionsRoot }),
          mcpServers: {}, toolExposure: { builtinComputerUse: true }, lazyBuiltinComputerUse: binding,
        } as never);
      };
      const idle = hooks();
      let names: string[] = [];
      await run(createLazyMcpBinding(idle), [(context) => {
        names = getCurrentTools(context.messages as never).map((tool) => tool.name);
        return fauxAssistantMessage([fauxText("Done.")]);
      }]);
      expect(names).toEqual([describeTool, callToolName]);
      expect(idle.order).toEqual([]);
      expect(connectSpy).not.toHaveBeenCalled();

      listings(FIXTURE_TOOLS);
      const used = hooks();
      const result = await run(createLazyMcpBinding(used), [
        fauxAssistantMessage([fauxToolCall(callToolName, { tool: "click", arguments: { x: 1, y: 2 } }, { id: "c-1" })], { stopReason: "toolUse" }),
        fauxAssistantMessage([fauxText("Done.")]),
      ]);
      expect(result.text).toBe("Done.");
      expect(used.order).toEqual(["enter", "confirm", "gate"]);
      expect(callTool).toHaveBeenCalledTimes(1);
      expect(closeSpy).toHaveBeenCalled();

      const prepared = hooks();
      const lease = await preparePiNativeDispatch("system", {
        model: { provider: "faux", model: "faux-model", reference: "faux:faux-model" },
        ...(() => {
          const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-model", contextWindow: 100_000, maxTokens: 4_096 }], tokensPerSecond: undefined! });
          const models = createModels();
          models.setProvider(faux.provider);
          faux.setResponses([fauxAssistantMessage([fauxText("Done.")])]);
          return { piResolvedModel: faux.getModel(), piResolvedModels: models };
        })(),
        effort: "none", allowedTools: [], compaction: { enabled: false },
        messages: [{ role: "user", content: "Fictional request" }], toolContext: createToolContext({ workspace: sessionsRoot }),
        mcpServers: {}, toolExposure: { builtinComputerUse: true }, lazyBuiltinComputerUse: createLazyMcpBinding(prepared),
      } as never);
      try {
        expect(lease.snapshot.tools.map((tool) => tool.name)).toEqual([describeTool, callToolName]);
        expect(prepared.order).toEqual([]);
      } finally { await lease.close(); }
    } finally { rmSync(sessionsRoot, { recursive: true, force: true }); }
  });
});
