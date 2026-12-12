import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ConversationHarnessRuntimeOptionsInput } from "@mono-agent/conversation";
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
      request({ metadata: { source: "web", web: { ...web, sharedBrowser: { schema: 2 } } } }),
      request({ metadata: { source: "web", web: { ...web, trigger: { kind: "cron" } } } }),
      request({ metadata: { source: "cron", cron: { jobId: "daily" }, web } }),
      request({ metadata: { source: "webhook", web } }),
      request({ metadata: { source: "telegram", web } }),
      request({ conversationId: "web:another-thread" }),
      request({ metadata: { source: "web", web: { ...web, turnId: 7 } } }),
      request({ signal: aborted.signal }),
    ]) {
      expect(await extension(input)).toEqual({ runtimeOptions: {}, cleanup: expect.any(Function) });
    }
    // No command tool and no shared-browser tool: nothing to offer.
    await createSharedBrowserRuntimeExtension({ sourceId: "agent-one", policy: { allowedTools: ["Read"], disallowedTools: [] }, createClient })(request());
    expect(createClient).not.toHaveBeenCalled();
    // A daily-rollover conversation id is still the same thread.
    createClient.mockResolvedValue({ status: "unavailable", reason: "extension_not_connected" });
    await (await extension(request({ conversationId: "web:thread1abcdef#2030-01-02" }))).cleanup?.();
    expect(createClient).toHaveBeenCalledWith({ sourceId: "agent-one", threadId: "thread1abcdef", turnId: "turn-1" });
  });

  it("routes Bash/Exec agent-browser to the relay by environment, tells the model the rules, and revokes at cleanup", async () => {
    const connection = connected();
    // The typed Browser tool gets its own capability, so its "current tab" is never the commands' tab.
    const toolConnection = connected({ endpoint: `ws://127.0.0.1:4100/internal/v1/browser/${"B".repeat(43)}/cdp` });
    const createClient = vi.fn(async (scope: { client?: string }) => scope.client === "tool" ? toolConnection : connection);
    const extension = createSharedBrowserRuntimeExtension({ sourceId: "agent-one", policy: allowAll, createClient: createClient as never });
    const bound = await extension(request());
    expect(createClient).toHaveBeenCalledWith({ sourceId: "agent-one", threadId: "thread1abcdef", turnId: "turn-1", client: "tool" });
    expect(bound.runtimeOptions?.toolEnvironment).toEqual({ schema: 1, values: { AGENT_BROWSER_CDP: ENDPOINT, AGENT_BROWSER_SESSION: expect.stringMatching(/^mono-[0-9a-f]{16}$/u) } });
    // A fresh daemon session per turn: another turn of the same thread never reuses it.
    const nextTurn = await extension(request({ metadata: { source: "web", web: { threadId: "thread1abcdef", turnId: "turn-2", sharedBrowser: { schema: 1 } } } }));
    const sessionOf = (options: typeof bound) => (options.runtimeOptions?.toolEnvironment as { values: Record<string, string> }).values.AGENT_BROWSER_SESSION;
    expect(sessionOf(nextTurn)).not.toBe(sessionOf(bound));
    await nextTurn.cleanup?.();
    expect(bound.runtimeOptions?.hostCapabilities).toEqual({ Browser: { available: true }, BrowserStatus: { available: true }, BrowserHandoff: { available: true } });
    const decorated = bound.decorateUserMessage!("Check the example shop");
    expect(decorated.startsWith("Check the example shop\n\n<shared_chrome status=\"connected\" group=\"mono · Check the example shop\">")).toBe(true);
    for (const rule of ["Use the Browser tool", "call BrowserHandoff", "`agent-browser tab list`", "`agent-browser tab <id>`", "The user is driving this tab", "BrowserHandoff", "Shared Chrome is not connected", "Never read, set or clear cookies", "without --cdp, --session or connect"]) {
      expect(decorated).toContain(rule);
    }
    expect(decorated).not.toContain(ENDPOINT);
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
    expect(connection.revoke).toHaveBeenCalledTimes(1);
    expect(toolConnection.revoke).toHaveBeenCalledTimes(1);
    await bound.cleanup?.();
    expect(connection.revoke).toHaveBeenCalledTimes(2);
    expect(toolConnection.revoke).toHaveBeenCalledTimes(2);
  });

  it("ends a waiting handoff with the turn", async () => {
    const turn = new AbortController();
    const connection = connected({
      handoff: vi.fn((_input: unknown, signal?: AbortSignal) => new Promise<"ended">((resolve) => signal?.addEventListener("abort", () => resolve("ended")))),
    });
    const bound = await createSharedBrowserRuntimeExtension({ sourceId: "agent-one", policy: allowAll, createClient: vi.fn().mockResolvedValue(connection) })(request({ signal: turn.signal }));
    await withTools(bound, async (client) => {
      const waiting = client.callTool({ name: "BrowserHandoff", arguments: { reason: "Approve the second factor." } });
      await vi.waitFor(() => expect(connection.handoff).toHaveBeenCalled());
      turn.abort();
      expect(textOf(await waiting)).toEqual({ outcome: "ended" });
    });
    await bound.cleanup?.();
  });

  it("is explicit when Chrome is away or the console refuses: no CDP environment, a model-visible notice, tools that say so", async () => {
    const onUnavailable = vi.fn();
    // Factories, so a rejection exists only once the extension awaits it.
    for (const [answer, reason] of [
      [() => Promise.resolve({ status: "unavailable" as const, reason: "extension_not_connected" }), "extension_not_connected"],
      [() => Promise.reject(Object.assign(new Error("refused"), { code: "console_tool_revoked" })), "console_tool_revoked"],
      [() => Promise.reject(new Error("socket hang up with http://secret/token")), "shared_browser_unavailable"],
    ] as const) {
      const bound = await createSharedBrowserRuntimeExtension({ sourceId: "agent-one", policy: allowAll, createClient: vi.fn().mockImplementation(answer), onUnavailable })(request());
      expect(bound.runtimeOptions).not.toHaveProperty("toolEnvironment");
      const decorated = bound.decorateUserMessage!("Check the example shop");
      expect(decorated).toContain(`<shared_chrome status="unavailable" reason="${reason}">`);
      expect(decorated).toContain("Shared Chrome is NOT available");
      expect(decorated).toContain("isolated headless browser without the user's logins");
      expect(decorated).toContain("The Browser tool works only with browser: \"isolated\" this turn");
      expect(decorated).not.toContain("secret");
      expect(bound.runtimeOptions?.hostCapabilities).toEqual({
        Browser: { available: true },
        BrowserStatus: { available: false, reason: "shared_chrome_unavailable" }, BrowserHandoff: { available: false, reason: "shared_chrome_unavailable" },
      });
      await withTools(bound, async (client) => {
        expect(textOf(await client.callTool({ name: "BrowserStatus", arguments: {} }))).toEqual({ connected: false, reason });
        expect((await client.callTool({ name: "BrowserHandoff", arguments: { reason: "Sign in." } })).isError).toBe(true);
        // Shared is the default and is never silently replaced by an isolated browser.
        const browsed = await client.callTool({ name: "Browser", arguments: { action: "open", url: "https://shop.example/" } });
        expect(browsed.isError).toBe(true);
        expect(browsed.structuredContent).toMatchObject({ schema: 1, browser: "shared", action: "open", ok: false, error: { code: "shared_chrome_unavailable" } });
      });
      await bound.cleanup?.();
      expect(onUnavailable).toHaveBeenLastCalledWith(reason);
    }
  });

  it("refuses an endpoint the agent's sandbox cannot reach, through the sandbox seam, and says why (R8)", async () => {
    const seam = vi.fn().mockReturnValue(false);
    const blocked = connected();
    const bound = await createSharedBrowserRuntimeExtension({
      sourceId: "agent-one", policy: allowAll, networkAllowsUrl: seam, createClient: vi.fn().mockResolvedValue(blocked),
      sandboxPolicy: { mode: "workspace-write", network: { mode: "allowlist", allowlist: ["example.com"] } } as unknown as SandboxPolicy,
    })(request());
    expect(seam).toHaveBeenCalledWith(expect.objectContaining({ network: { mode: "allowlist", allowlist: ["example.com"] } }), ENDPOINT.replace(/^ws:/u, "http:"));
    expect(blocked.revoke).toHaveBeenCalledTimes(1);
    expect(bound.runtimeOptions).not.toHaveProperty("toolEnvironment");
    expect(bound.decorateUserMessage!("x")).toContain('reason="sandbox_blocks_loopback"');
    expect(bound.decorateUserMessage!("x")).toContain("sandbox network policy blocks the loopback address");
    await bound.cleanup?.();

    // The host sandbox's own rule: no network refuses the relay, localhost-only admits it.
    for (const [network, routed] of [[{ mode: "none" }, false], [{ mode: "localhost" }, true], [{ mode: "all" }, true]] as const) {
      const connection = connected();
      const result = await createSharedBrowserRuntimeExtension({
        sourceId: "agent-one", policy: allowAll, createClient: vi.fn().mockResolvedValue(connection),
        sandboxPolicy: { mode: "workspace-write", network } as unknown as SandboxPolicy,
      })(request());
      expect(result.runtimeOptions?.toolEnvironment !== undefined, network.mode).toBe(routed);
      await result.cleanup?.();
    }
  });

  it("offers the environment without tools when the tools are denied, and nothing for a policy without commands", async () => {
    const connection = connected();
    const bound = await createSharedBrowserRuntimeExtension({
      sourceId: "agent-one", policy: { allowedTools: ["Bash"], disallowedTools: [] }, createClient: vi.fn().mockResolvedValue(connection),
    })(request());
    expect(bound.runtimeOptions).toEqual({ toolEnvironment: { schema: 1, values: { AGENT_BROWSER_CDP: ENDPOINT, AGENT_BROWSER_SESSION: expect.stringMatching(/^mono-[0-9a-f]{16}$/u) } } });
    expect(bound.decorateUserMessage!("x")).not.toContain("BrowserStatus");
    await bound.cleanup?.();
    expect(connection.revoke).toHaveBeenCalledTimes(1);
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
