import { dirname, join } from "node:path";
import { link, mkdir, writeFile, rm } from "node:fs/promises";
import { afterEach, beforeEach } from "vitest";
import { failClosedSandboxPolicy, protectSandboxRoots } from "@mono-agent/turn/host/sandbox";
import { accepted, browserRequest, scope } from "./browser-dispatch-fixture.js";
import { nativeBrowserTarget, npmBrowserLayout } from "./npm-agent-browser-fixture.js";
import { trustedTestScratch } from "./trusted-test-scratch.js";
import { browserTurnOperator } from "../channels/browser-intent.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { managedProjectSkillFiles } from "../skills/project-skills.js";
import { createConversationHarness, type ConversationHarnessRuntimeOptionsInput } from "@mono-agent/conversation";
import type { SandboxPolicy } from "@mono-agent/turn/host/types";
import type { WebSharedBrowserConnection } from "@mono-agent/web";
import { describe, expect, it, vi } from "vitest";

import { composeRuntimeOptionExtensions } from "../composition/runtime-option-extensions.js";
import { createSharedBrowserRuntimeExtension, isBrowserToolOffered, isSharedBrowserToolAllowed, SHARED_BROWSER_MCP_SERVER_NAME } from "../request-tools/shared-browser.js";

const ENDPOINT = `ws://127.0.0.1:4100/internal/v1/browser/${"A".repeat(43)}/cdp`;
const allowAll = { allowedTools: ["*"], disallowedTools: [] };

const request = (patch: { metadata?: Record<string, unknown>; conversationId?: string; signal?: AbortSignal } = {}): ConversationHarnessRuntimeOptionsInput => ({
  request: {
    conversationId: patch.conversationId ?? "web:thread1abcdef", userMessage: "Check the example shop", abortSignal: patch.signal ?? new AbortController().signal,
    metadata: patch.metadata ?? { source: "web", web: { threadId: "thread1abcdef", turnId: "turn-1", ownerText: "Check the example shop", sharedBrowser: { schema: 1 } } },
  },
  runId: "run", context: {} as never,
});

function connected(overrides: Partial<Extract<WebSharedBrowserConnection, { status: "connected" }>> = {}) {
  return {
    status: "connected" as const,
    endpoint: ENDPOINT,
    group: { title: "mono · Check the example shop" },
    describe: vi.fn().mockResolvedValue({ connected: true, tabs: [{ targetId: "T1", title: "Example", url: "https://example.com/", shared: false, userDriving: false }] }),
    handoff: vi.fn().mockResolvedValue("done"),
    revoke: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

async function withTools<T>(bound: Awaited<ReturnType<ReturnType<typeof createSharedBrowserRuntimeExtension>>>, use: (client: Client) => Promise<T>): Promise<T> {
  const spec = (bound.runtimeOptions?.mcpServers as Record<string, { url: string }>)[SHARED_BROWSER_MCP_SERVER_NAME]!;
  const client = new Client({ name: "shared-browser-test", version: "1" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(spec.url)) as never);
    return await use(client);
  } finally { await client.close(); }
}

const textOf = (result: unknown): unknown => JSON.parse(((result as { content: Array<{ text: string }> }).content[0]!).text);

let workspace: string;
let browserCommand: string;
beforeEach(async () => {
  workspace = trustedTestScratch("browser-dispatch-");
  browserCommand = join(workspace, "browser");
  await writeFile(browserCommand, "#!/bin/sh\ntest \"$1\" = --version && echo 'agent-browser 0.33.1'\n", { mode: 0o700 });
});
afterEach(async () => { await rm(workspace, { recursive: true, force: true }); });
const grants = () => {
  const commands = connected();
  const tool = connected({ endpoint: ENDPOINT.replace("A".repeat(43), "B".repeat(43)) });
  return { commands, tool, createClient: vi.fn(async ({ client }: { client?: string }) => client === "tool" ? tool : commands) };
};
const options = () => ({ sourceId: scope.sourceId, policy: allowAll, browserCommand, workspace });

describe("shared Chrome turn wiring", () => {
  it("honors every policy spelling and deny for its tools", () => {
    for (const name of ["BrowserStatus", "BrowserHandoff"] as const) {
      for (const alias of [name, `mcp__${SHARED_BROWSER_MCP_SERVER_NAME}__${name}`, `mcp__${SHARED_BROWSER_MCP_SERVER_NAME}__*`, "*"]) {
        expect(isSharedBrowserToolAllowed(name, { allowedTools: [alias], disallowedTools: [] })).toBe(true);
        expect(isSharedBrowserToolAllowed(name, { allowedTools: ["*"], disallowedTools: [alias] })).toBe(false);
      }
      expect(isSharedBrowserToolAllowed(name, { allowedTools: ["Read"], disallowedTools: [] })).toBe(false);
    }
  });

  it("offers Browser only beside Bash or Exec, by its own name or allow-all, never through the server wildcard", () => {
    const offered = (allowedTools: string[], disallowedTools: string[] = []) => isBrowserToolOffered({ allowedTools, disallowedTools });
    expect(offered(["*"])).toBe(true);
    expect(offered(["Browser", "Bash"])).toBe(true);
    expect(offered([`mcp__${SHARED_BROWSER_MCP_SERVER_NAME}__Browser`, "Exec"])).toBe(true);
    expect(offered(["Browser"])).toBe(false);
    expect(offered([`mcp__${SHARED_BROWSER_MCP_SERVER_NAME}__*`, "Bash"])).toBe(false);
    expect(offered(["*"], ["Bash", "Exec"])).toBe(false);
    expect(offered(["*"], ["Browser"])).toBe(false);
    expect(offered(["*"], [`mcp__${SHARED_BROWSER_MCP_SERVER_NAME}__*`])).toBe(false);
  });

  it("asks only for owner web turns the console marked, never cron, webhook, channel or forged turns", async () => {
    const createClient = vi.fn();
    const extension = createSharedBrowserRuntimeExtension({ sourceId: "agent-one", policy: allowAll, createClient });
    const web = { threadId: "thread1abcdef", turnId: "turn-1", sharedBrowser: { schema: 1 } };
    const aborted = new AbortController();
    aborted.abort();
    for (const input of [
      request({ metadata: { source: "web", web: { ...web, sharedBrowser: undefined } } }),
      request(),
      request({ metadata: { source: "web", web: { ...web, trigger: { kind: "cron" } } } }),
      request({ metadata: { source: "cron", cron: { jobId: "daily" }, web } }),
      request({ metadata: { source: "webhook", web } }),
      request({ metadata: { source: "telegram", web } }),
      request({ conversationId: "web:another-thread" }),
      request({ metadata: { source: "web", web: { ...web, turnId: 7 } } }),
      request({ signal: aborted.signal }),
    ]) {
      expect(await extension(input)).toEqual({});
    }
    await expect(extension(browserRequest())).rejects.toMatchObject({ code: "browser_binding_failed" });
    expect(createClient).not.toHaveBeenCalled();
  });

  it("routes only foreground shared turns to independent grants, without workflow decoration", async () => {
    const { commands: connection, tool: toolConnection, createClient } = grants();
    const extension = createSharedBrowserRuntimeExtension({ ...options(), createClient });
    const input = browserRequest();
    const bound = await accepted(input, () => extension({ ...input, request: { ...input.request, conversationId: `web:${scope.threadId}#2030-01-02` } }));
    expect(createClient).toHaveBeenCalledWith(expect.objectContaining({ admission: scope, client: "tool" }));
    expect(bound.runtimeOptions?.toolEnvironment).toEqual({ schema: 1, values: { AGENT_BROWSER_CDP: ENDPOINT, AGENT_BROWSER_SESSION: expect.stringMatching(/^mono-[0-9a-f]{16}$/u) } });
    expect(bound.decorateUserMessage).toBeUndefined();
    await withTools(bound, async (client) => {
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toEqual(["Browser", "BrowserStatus", "BrowserHandoff"]);
      expect(JSON.stringify(listed)).not.toMatch(/capability|endpoint|token|127\.0\.0\.1/u);
      expect(textOf(await client.callTool({ name: "BrowserStatus", arguments: {} }))).toEqual(await connection.describe());
      const handoff = await client.callTool({ name: "BrowserHandoff", arguments: { reason: "Sign in to the example shop, then press Done.", targetId: "T1" } });
      expect(textOf(handoff)).toEqual({ outcome: "done" });
      expect(connection.handoff).toHaveBeenCalledWith({ reason: "Sign in to the example shop, then press Done.", targetId: "T1" }, expect.any(AbortSignal));
      expect((await client.callTool({ name: "BrowserHandoff", arguments: { reason: "" } })).isError).toBe(true);
    });
    await bound.cleanup?.();
    await bound.cleanup?.();
    expect(connection.revoke).toHaveBeenCalledTimes(1);
    expect(toolConnection.revoke).toHaveBeenCalledTimes(1);
  });

  it("adds only an index entry across off, shared, isolated and off turns, never the workflow or a lasting grant", async () => {
    const identityPath = join(workspace, "IDENTITY.md");
    const skillsRoot = join(workspace, "skills");
    await writeFile(identityPath, "Example agent.");
    const files = managedProjectSkillFiles();
    const install = async (name: string) => {
      const skill = files.find(item => item.path === `skills/${name}/SKILL.md`)!;
      const path = join(workspace, skill.path);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, skill.contents);
    };
    await install("mono-agent-memory");
    const { createClient } = grants();
    const extension = createSharedBrowserRuntimeExtension({ ...options(), createClient });
    const calls: { prompt: string; envelope: string; names: string[]; tools: string[]; environment: boolean }[] = [];
    const harness = createConversationHarness({
      identityPath, skillsRoot, selectedSkills: ["mono-agent-memory"], skillDisclosure: "index",
      model: { provider: "openai-codex", model: "example", reference: "openai-codex:example" },
      toolPolicy: allowAll, runtimeOptionsForRequest: extension,
      runtime: { async run(prompt, runtimeOptions) {
        const tools = runtimeOptions.mcpServers?.[SHARED_BROWSER_MCP_SERVER_NAME]
          ? await withTools({ runtimeOptions }, async client => (await client.listTools()).tools.map(tool => tool.name)) : [];
        calls.push({ prompt, envelope: String(runtimeOptions.messages.at(-1)?.content), tools,
          names: (runtimeOptions.skills as { name: string }[]).map(item => item.name),
          environment: Boolean(runtimeOptions.toolEnvironment?.values?.AGENT_BROWSER_CDP) });
        return { text: "ok" };
      } },
    });
    const plain = (userMessage: string) => harness.run({ conversationId: `web:${scope.threadId}`, userMessage, abortSignal: new AbortController().signal });
    await plain("Hello"); // Existing memory-only agent.
    await install("mono-agent-browser");
    await plain("Use Chrome $mono-agent-browser");
    expect(createClient).not.toHaveBeenCalled();
    for (const mode of ["shared", "isolated"] as const) {
      const input = browserRequest(mode);
      await accepted(input, () => harness.run(input.request), mode);
    }
    await plain("Thanks");
    expect(calls.map(call => call.tools)).toEqual([[], [], ["Browser", "BrowserStatus", "BrowserHandoff"], ["Browser"], []]);
    expect(calls.map(call => call.environment)).toEqual([false, false, true, false, false]);
    expect(calls.map(call => call.envelope.includes('"Browser":{"available":true}'))).toEqual([false, false, true, true, false]);
    expect(calls[0]!.names).toEqual(["mono-agent-memory"]);
    for (const { prompt, names, envelope } of calls.slice(1)) {
      expect(names).toContain("mono-agent-browser");
      expect(prompt).toContain("# Configure memory");
      expect(prompt.replace(/^- \*\*mono-agent-browser\*\* — [^\n]+\n/mu, "")).toBe(calls[0]!.prompt);
      expect(prompt.length - calls[0]!.prompt.length).toBeLessThan(120);
      expect(prompt + envelope).not.toMatch(/tab_select|Working with a browser|AGENT_BROWSER_CDP|127\.0\.0\.1/u);
    }
  });

  it("ends a waiting handoff with the turn", async () => {
    const turn = new AbortController();
    const connection = connected({
      handoff: vi.fn((_input: unknown, signal?: AbortSignal) => new Promise<"ended">((resolve) => signal?.addEventListener("abort", () => resolve("ended")))),
    });
    const input = browserRequest("shared", turn.signal);
    const bound = await accepted(input, () => createSharedBrowserRuntimeExtension({ ...options(), createClient: vi.fn().mockResolvedValueOnce(connection).mockResolvedValueOnce(grants().tool) })(input));
    await withTools(bound, async (client) => {
      const waiting = client.callTool({ name: "BrowserHandoff", arguments: { reason: "Approve the second factor." } });
      await vi.waitFor(() => expect(connection.handoff).toHaveBeenCalled());
      turn.abort();
      expect(textOf(await waiting)).toEqual({ outcome: "ended" });
    });
    await bound.cleanup?.();
  });

  it("requires a live one-use owner claim, exact thread, source, mode and original metadata identity", async () => {
    const createClient = vi.fn();
    const extension = createSharedBrowserRuntimeExtension({ ...options(), createClient });
    const input = browserRequest();
    const verify = vi.fn(async () => { throw new Error("private"); });
    const run = vi.fn(async () => extension(input));
    await expect(browserTurnOperator(scope.sourceId, verify).run(scope, input.request.metadata!, run)).rejects.toMatchObject({ code: "browser_binding_failed" });
    expect(run).not.toHaveBeenCalled();
    for (const patch of [{ turnId: "other" }, { userMessageId: "other" }, { sourceId: "other" }, { mode: "isolated" as const }, { threadId: "other" }]) {
      await expect(browserTurnOperator(scope.sourceId, async () => {}).run({ ...scope, ...patch }, input.request.metadata!, run)).rejects.toMatchObject({ code: "browser_binding_failed" });
    }
    await expect(accepted(input, () => extension(browserRequest()))).rejects.toMatchObject({ code: "browser_binding_failed" });
    const infer = vi.fn();
    await expect(accepted(input, async () => {
      await extension(request({ metadata: {} }));
      infer();
    })).rejects.toMatchObject({ code: "browser_binding_failed" });
    expect(infer).not.toHaveBeenCalled();
    expect(createClient).not.toHaveBeenCalled();
  });

  it("refuses overrides, denials, aborted requests and restricted networks before any grant", async () => {
    const createClient = vi.fn();
    const input = browserRequest();
    const extension = createSharedBrowserRuntimeExtension({ ...options(), createClient });
    for (const overlay of [{ toolPolicyOverride: {} as never }, { runtimeOptions: { disallowedTools: ["Browser"] } },
      { runtimeOptions: { disallowedTools: ["Exec", "Bash"] } },
      { runtimeOptions: { sandboxEngine: {}, sandboxPolicy: failClosedSandboxPolicy({ root: workspace, network: { mode: "none", allowlist: [] } }) } }]) {
      await expect(accepted(input, () => extension(input, overlay))).rejects.toMatchObject({ code: "browser_binding_failed" });
    }
    const aborted = browserRequest("shared", AbortSignal.abort());
    await expect(accepted(aborted, () => extension(aborted))).rejects.toMatchObject({ code: "browser_binding_failed" });
    await writeFile(browserCommand, "#!/bin/sh\necho 'agent-browser 0.30.0'\n");
    await expect(accepted(input, () => extension(input))).rejects.toMatchObject({ code: "browser_binding_failed" });
    expect(createClient).not.toHaveBeenCalled();
  });

  it("merges stable and additional native protected roots for the probe and the actual typed command", async () => {
    const base = failClosedSandboxPolicy({ root: workspace, tempRoot: "/tmp", network: { mode: "all", allowlist: [] } });
    const roots = [join(workspace, "stable"), join(workspace, "overlay")];
    const policies: SandboxPolicy[] = [];
    const input = browserRequest();
    const extension = createSharedBrowserRuntimeExtension({ ...options(), ...grants(), sandboxPolicy: protectSandboxRoots(base, [roots[0]!]),
      browserCli: { prepare: async ({ command, policy }) => {
        policies.push(policy!);
        expect(command.command).toBe(browserCommand);
        return { ...command, args: command.args!, cwd: command.cwd!, sandboxed: command.args?.[0] === "--version" };
      } } });
    const bound = await accepted(input, () => extension(input, { runtimeOptions: { sandboxPolicy: protectSandboxRoots(base, [roots[1]!]), sandboxEngine: {} } }));
    try {
      await withTools(bound, async client => {
        const result = await client.callTool({ name: "Browser", arguments: { action: "open", url: "https://shop.example" } });
        expect(result.isError).toBe(true);
      });
      expect(policies.length).toBeGreaterThanOrEqual(2);
      for (const policy of policies) expect(policy.protectedRoots).toEqual(expect.arrayContaining(roots));
    } finally { await bound.cleanup?.(); }
  });

  it("revokes partial grants, or both on final generation loss; never falls back", async () => {
    for (const partial of [true, false]) {
      const { commands, tool } = grants();
      const createClient = vi.fn().mockResolvedValueOnce(commands).mockResolvedValueOnce(partial ? { status: "unavailable" } : tool);
      const operator = browserTurnOperator(scope.sourceId, async (_, phase) => { if (phase === "bind") throw new Error("private"); });
      const input = browserRequest();
      const infer = vi.fn();
      await expect(operator.run(scope, input.request.metadata!, async () => {
        await createSharedBrowserRuntimeExtension({ ...options(), createClient })(input);
        infer();
      })).rejects.toMatchObject({ code: "browser_binding_failed" });
      expect(infer).not.toHaveBeenCalled();
      expect(commands.revoke).toHaveBeenCalledOnce();
      expect(tool.revoke).toHaveBeenCalledTimes(partial ? 0 : 1);
    }
  });

  it.each(["isolated", "shared"] as const)("offers only authorized %s tools and rejects mode switches before launch", async mode => {
    const input = browserRequest(mode);
    const { createClient } = grants();
    const extension = createSharedBrowserRuntimeExtension({ ...options(), createClient, policy: { allowedTools: ["Browser", "Exec", "BrowserStatus"] } });
    const bound = await accepted(input, () => extension(input), mode);
    try {
      if (mode === "isolated") {
        expect(createClient).not.toHaveBeenCalled();
        expect(bound.runtimeOptions?.toolEnvironment).toBeUndefined();
      }
      await withTools(bound, async client => {
        expect((await client.listTools()).tools.map(t => t.name)).toEqual(mode === "isolated" ? ["Browser"] : ["Browser", "BrowserStatus"]);
        const mismatch = await client.callTool({ name: "Browser", arguments: { action: "snapshot", ...(mode === "shared" ? { browser: "isolated" } : {}) } });
        expect(mismatch.structuredContent).toMatchObject({ ok: false, error: { code: "browser_mode_mismatch" } });
      });
    } finally { await bound.cleanup?.(); }
  });

  it.skipIf(nativeBrowserTarget() === undefined)("binds shared and isolated turns to a global npm install by default, never past an unaccounted link", async () => {
    const layout = await npmBrowserLayout(workspace);
    const { createClient } = grants();
    const extension = createSharedBrowserRuntimeExtension({ sourceId: scope.sourceId, policy: allowAll, workspace, createClient,
      browserCli: { hostEnv: { PATH: layout.bin } } });
    for (const mode of ["shared", "isolated"] as const) {
      const input = browserRequest(mode);
      const bound = await accepted(input, () => extension(input), mode);
      await bound.cleanup?.();
    }
    expect(createClient).toHaveBeenCalledTimes(2);
    await link(layout.native, join(workspace, "extra"));
    for (const mode of ["shared", "isolated"] as const) {
      const input = browserRequest(mode);
      await expect(accepted(input, () => extension(input), mode)).rejects.toMatchObject({ code: "browser_binding_failed" });
    }
    expect(createClient).toHaveBeenCalledTimes(2);
  });

  it("combines tool environments from several request extensions", async () => {
    const compose = composeRuntimeOptionExtensions([
      async () => ({ runtimeOptions: { toolEnvironment: { schema: 1, values: { FIRST: "1", SHARED: "first" }, pathPrepend: ["/first"] } }, cleanup: async () => {} }),
      async () => ({ runtimeOptions: { toolEnvironment: { schema: 1, values: { AGENT_BROWSER_CDP: ENDPOINT, SHARED: "second" } } }, cleanup: async () => {} }),
    ])!;
    const bound = await compose(request());
    expect(bound.runtimeOptions?.toolEnvironment).toEqual({ schema: 1, values: { FIRST: "1", AGENT_BROWSER_CDP: ENDPOINT, SHARED: "second" }, pathPrepend: ["/first"] });
  });
});
