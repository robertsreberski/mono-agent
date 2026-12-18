import { chmod, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadMonoAgentConfig, type MonoAgentConfig } from "@mono-agent/config";
import type { BrowserTurnScope } from "@mono-agent/channel-operator";
import type { ConversationHarnessRuntimeOptionsInput } from "@mono-agent/conversation";
import { resolveSubagentRoute } from "@mono-agent/contracts";
import { accessFor, primaryFixture } from "./fixtures/native-child.js";
import type { RuntimeRunOptions, RuntimeSubagentRunRequest, RuntimeSubagentsOptions } from "@mono-agent/turn/host/types";

import { browserTurnOperator, computerExposure } from "../channels/browser-intent.js";
import { buildSubagentsOptions, createSubagentsRuntimeExtension } from "../composition/configured-subagents.js";
import { configuredToolPolicyInput } from "../host/computer-use.js";
import { createComputerUseDispatchBinding, createComputerUseRuntimeExtension } from "../request-tools/computer-use.js";
import { createSharedBrowserRuntimeExtension } from "../request-tools/shared-browser.js";
import { trustedTestScratch } from "./trusted-test-scratch.js";

// Fictional agent, thread and fake driver; nothing here reaches a desktop.
let dir: string;
let command: string;
let config: MonoAgentConfig;
beforeEach(async () => {
  dir = trustedTestScratch("computer-exposure-");
  command = join(dir, "cua-driver");
  await writeFile(command, `#!${process.execPath}\nprocess.exit(0);\n`);
  await chmod(command, 0o755);
  const jsonPath = join(dir, "config.json");
  await writeFile(jsonPath, JSON.stringify({ runtime: { model: "openai:gpt-5.5" }, context: { identityPath: "IDENTITY.md" },
    tools: { computerUse: { backend: "cua-driver", command } },
    subagents: { enabled: true, definitions: { version: 2, profiles: [
      { name: "desk", description: "Desktop helper", prompt: "Help.", native: { mcpServers: ["computer-use"] } },
    ] } } }));
  config = await loadMonoAgentConfig({ cwd: dir, jsonPath });
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const base = { version: 2 as const, computer: true as const, sourceId: "agent-one", instance: "generation-one", dispatchId: "C".repeat(43),
  threadId: "thread1abcdef", turnId: "turn-1", userMessageId: "message-1" };
function ownerRequest(web: Record<string, unknown> = { computerUse: { schema: 1 } }, metadata?: Record<string, unknown>): ConversationHarnessRuntimeOptionsInput {
  return {
    request: { conversationId: `web:${base.threadId}`, userMessage: "Open the example notes app", abortSignal: new AbortController().signal,
      metadata: metadata ?? { source: "web", web: { threadId: base.threadId, turnId: base.turnId, userMessageId: base.userMessageId, ownerText: "Open the example notes app", ...web } } },
    runId: "run", context: {} as never,
  };
}
const operator = (verify: (scope: BrowserTurnScope, phase: "claim" | "bind") => Promise<void> = vi.fn(async () => {}), configured = true) => ({ verify, operator: browserTurnOperator(base.sourceId, verify, { configured }) });

async function dispatch(options: RuntimeSubagentsOptions, overrides: Partial<RuntimeSubagentRunRequest> = {}) {
  const definition = options.definitions![0]!;
  const route = resolveSubagentRoute(definition.grant, { parent: { model: config.runtime.model, context1M: false } });
  const choiceAccess = accessFor(dir);
  const choicePin = await options.pinChoice!({ definition, selected: route, access: choiceAccess, cwd: dir });
  const deadlineAt = Date.now() + 60_000;
  return options.run!({ definition, route, choiceAccess, choicePin, prompt: "Look", matchesChoicePrompt: (text) => text === "Look",
    cwd: dir, callId: "desktop", callIndex: 1, depth: 1, maxTurns: 2, abortSignal: new AbortController().signal,
    deadlineAt, turnBudget: { deadlineAt, phase: "main", limitedBy: "turn_timeout" }, onEvent: () => {}, armChoice: async () => {}, ...overrides });
}

describe("built-in desktop exposure on the web operator responder", () => {
  it("is configured only for tui/ACP operator clients and withheld for web, unknown or missing metadata", async () => {
    expect(computerExposure({ source: "tui" })).toBe("configured");
    expect(computerExposure({ source: "acp" })).toBe("configured");
    for (const metadata of [undefined, {}, { source: "web" }, { source: "cron" }, { source: "telegram" }]) expect(computerExposure(metadata)).toBe("withheld");
    // A web-client turn is marked at ingress: rebuilt metadata cannot claim to be a tui client.
    const { operator: op } = operator();
    await op.runWeb!({ source: "web" }, async () => { expect(computerExposure({ source: "tui" })).toBe("withheld"); });
  });

  it("starts nothing and adds only a short fact on unselected owner turns; wakes and other channels get nothing new", async () => {
    const extension = createComputerUseRuntimeExtension({ config });
    expect(extension(ownerRequest({}))).toEqual({ runtimeOptions: { hostCapabilities: { "computer-use": { available: false, reason: "not_selected_for_this_message" } } } });
    expect(extension(ownerRequest({ trigger: "job" }))).toEqual({});
    expect(extension(ownerRequest({}, { source: "web", web: { trigger: "job" } }))).toEqual({});
    expect(extension(ownerRequest({}, { source: "tui" }))).toEqual({ runtimeOptions: { mcpServers: { "computer-use": { command, args: ["mcp"] } } } });
    const { computerUse: _computerUse, ...withoutComputer } = config.tools;
    const unconfigured = { ...config, tools: withoutComputer } as MonoAgentConfig;
    expect(createComputerUseRuntimeExtension({ config: unconfigured })(ownerRequest({}, { source: "tui" }))).toEqual({});
    // The static policy leaves the built-in to the request; a same-named custom server is unaffected without tools.computerUse.
    expect(configuredToolPolicyInput(config, undefined, undefined, { builtinComputerUse: "request" }).mcpServers).toBeUndefined();
    const custom = join(dir, "mcp.json");
    await writeFile(custom, JSON.stringify({ mcpServers: { "computer-use": { command: "example-desktop", args: [] } } }));
    const customConfig = { ...unconfigured, tools: { ...unconfigured.tools, mcpConfigPath: custom } } as MonoAgentConfig;
    expect(configuredToolPolicyInput(customConfig, undefined, undefined, { builtinComputerUse: "request" }).mcpServers).toEqual({ "computer-use": { command: "example-desktop", args: [] } });
    expect(createComputerUseRuntimeExtension({ config: customConfig })(ownerRequest({}))).toEqual({});
  });

  it("admits one exact Computer-only dispatch once, with one claim and one bind, and requires the server to start", async () => {
    // Like the console's one-shot state machine: each phase of a dispatch confirms once.
    const confirmed = new Set<string>();
    const { verify, operator: op } = operator(vi.fn(async (scope: BrowserTurnScope, phase: string) => {
      const key = `${scope.dispatchId}:${phase}`;
      if (confirmed.has(key)) throw new Error("refused");
      confirmed.add(key);
    }));
    const extension = createSharedBrowserRuntimeExtension({ sourceId: base.sourceId, policy: { allowedTools: ["Read"], disallowedTools: [] },
      computer: createComputerUseDispatchBinding({ config }) });
    const input = ownerRequest();
    const metadata = input.request.metadata!;
    const bound = await op.run(base, metadata, async () => {
      // Before its own binding, the selected message carries no interim "not selected" fact.
      expect(createComputerUseRuntimeExtension({ config })(input)).toEqual({});
      const result = await extension(input);
      expect(computerExposure(metadata)).toBe("admitted");
      return result;
    });
    // No Chrome policy, CLI or relay grant was needed for Use Computer alone.
    expect(bound.runtimeOptions).toEqual({
      mcpServers: { "computer-use": { command, args: ["mcp"] } },
      requiredMcpTools: { "computer-use": [] },
      hostCapabilities: { "computer-use": { available: true } },
    });
    expect((verify as ReturnType<typeof vi.fn>).mock.calls.map(call => (call as unknown[])[1])).toEqual(["claim", "bind"]);
    expect(computerExposure(metadata)).toBe("withheld");
    expect(createComputerUseRuntimeExtension({ config })(input)).toMatchObject({ runtimeOptions: { hostCapabilities: { "computer-use": { reason: "not_selected_for_this_message" } } } });
    // A Chrome-only dispatch still tells the model Use Computer was not selected.
    const chromeOnly = ownerRequest({ sharedBrowser: { schema: 2, mode: "shared" } });
    let interim: unknown;
    // Never bound here, so the operator refuses the turn afterwards; only the interim fact matters.
    await expect(op.run({ ...base, version: 1, computer: undefined, mode: "shared", dispatchId: "E".repeat(43) } as never, chromeOnly.request.metadata!, async () => {
      interim = createComputerUseRuntimeExtension({ config })(chromeOnly);
      return {};
    })).rejects.toMatchObject({ code: "browser_binding_failed" });
    expect(interim).toMatchObject({ runtimeOptions: { hostCapabilities: { "computer-use": { reason: "not_selected_for_this_message" } } } });
    // Replay of the same metadata or scope after settlement cannot take a second dispatch.
    await expect(extension(input)).rejects.toMatchObject({ code: "browser_binding_failed" });
    await expect(op.run(base, metadata, async () => extension(input))).rejects.toMatchObject({ code: "browser_binding_failed" });
  });

  it("refuses dropped metadata, mismatched hints, overrides, continuations, a missing driver and unadvertised agents without granting", async () => {
    const missing = { ...config, tools: { ...config.tools, computerUse: { backend: "cua-driver" as const, command: join(dir, "absent") } } } as MonoAgentConfig;
    const cases: Array<[string, BrowserTurnScope, (input: ConversationHarnessRuntimeOptionsInput) => ConversationHarnessRuntimeOptionsInput, MonoAgentConfig?]> = [
      ["rebuilt metadata", base, input => ({ ...input, request: { ...input.request, metadata: { ...input.request.metadata } } })],
      ["missing hint", base, () => ownerRequest({})],
      ["browser hint on Computer-only", base, () => ownerRequest({ computerUse: { schema: 1 }, sharedBrowser: { schema: 2, mode: "shared" } })],
      ["continuation", base, input => ({ ...input, request: { ...input.request, continuation: { continuationId: "c", originRunId: "r", toolsDisabled: true, deferHistoryCommit: true } as never } })],
      ["missing driver", base, input => input, missing],
    ];
    for (const [label, scope, mutate, which] of cases) {
      const { verify, operator: op } = operator();
      const extension = createSharedBrowserRuntimeExtension({ sourceId: base.sourceId, policy: { allowedTools: ["*"], disallowedTools: [] },
        computer: createComputerUseDispatchBinding({ config: which ?? config }) });
      const input = ownerRequest();
      await expect(op.run(scope, input.request.metadata!, async () => extension(mutate(input))), label).rejects.toMatchObject({ code: "browser_binding_failed" });
      expect((verify as ReturnType<typeof vi.fn>).mock.calls.map(call => (call as unknown[])[1]), label).toEqual(["claim"]);
    }
    const override = vi.fn(async () => {});
    const extension = createSharedBrowserRuntimeExtension({ sourceId: base.sourceId, policy: { allowedTools: ["*"], disallowedTools: [] },
      computer: createComputerUseDispatchBinding({ config }) });
    const input = ownerRequest();
    await expect(browserTurnOperator(base.sourceId, override, { configured: true }).run(base, input.request.metadata!,
      async () => extension(input, { toolPolicyOverride: { allowedTools: [] } as never }))).rejects.toMatchObject({ message: expect.stringContaining("Use Computer") });
    // An agent that did not advertise Use Computer refuses before any claim.
    const old = vi.fn(async () => {});
    await expect(browserTurnOperator(base.sourceId, old).run(base, input.request.metadata!, async () => ({}))).rejects.toMatchObject({ code: "browser_binding_failed" });
    await expect(browserTurnOperator(base.sourceId, old, { configured: false }).run(base, input.request.metadata!, async () => ({}))).rejects.toMatchObject({ code: "browser_binding_failed" });
    expect(old).not.toHaveBeenCalled();
  });

  it("binds Chrome and Computer together all-or-neither, with Chrome's own checks still applied", async () => {
    const browserCommand = join(dir, "browser");
    await writeFile(browserCommand, "#!/bin/sh\ntest \"$1\" = --version && echo 'agent-browser 0.33.1'\n", { mode: 0o700 });
    const connection = (endpoint: string) => ({ status: "connected" as const, endpoint, group: { title: "mono · Example" },
      describe: vi.fn(), handoff: vi.fn(), revoke: vi.fn(async () => {}) });
    const run = async (which: MonoAgentConfig, policy = { allowedTools: ["*"], disallowedTools: [] as string[] }) => {
      const commands = connection(`ws://127.0.0.1:4100/internal/v1/browser/${"A".repeat(43)}/cdp`);
      const tool = connection(`ws://127.0.0.1:4100/internal/v1/browser/${"B".repeat(43)}/cdp`);
      const extension = createSharedBrowserRuntimeExtension({ sourceId: base.sourceId, policy, browserCommand, workspace: dir,
        createClient: vi.fn(async ({ client }: { client?: string }) => client === "tool" ? tool : commands) as never,
        computer: createComputerUseDispatchBinding({ config: which }) });
      const verify = vi.fn(async () => {});
      const input = ownerRequest({ computerUse: { schema: 1 }, sharedBrowser: { schema: 2, mode: "shared" } });
      const result = browserTurnOperator(base.sourceId, verify, { configured: true }).run({ ...base, mode: "shared" }, input.request.metadata!, async () => extension(input));
      return { result, verify, revoked: () => commands.revoke.mock.calls.length + tool.revoke.mock.calls.length };
    };
    const both = await run(config);
    const bound = await both.result;
    expect(Object.keys(bound.runtimeOptions?.mcpServers as object).sort()).toEqual(["computer-use", "mono-agent-shared-browser"]);
    expect(bound.runtimeOptions?.hostCapabilities).toMatchObject({ Browser: { available: true }, "computer-use": { available: true } });
    expect(bound.runtimeOptions?.toolEnvironment).toBeDefined();
    // Both halves stay required through tool startup: a browser endpoint that later fails or offers only a helper stops the run.
    expect(bound.runtimeOptions?.requiredMcpTools).toEqual({ "computer-use": [], "mono-agent-shared-browser": ["Browser"] });
    expect(both.verify.mock.calls.map(call => (call as unknown[])[1])).toEqual(["claim", "bind"]);
    await bound.cleanup?.();
    // Missing driver: the browser half is revoked and nothing binds.
    const missing = { ...config, tools: { ...config.tools, computerUse: { backend: "cua-driver" as const, command: join(dir, "absent") } } } as MonoAgentConfig;
    const broken = await run(missing);
    await expect(broken.result).rejects.toMatchObject({ message: expect.stringContaining("Browser and desktop") });
    expect(broken.revoked()).toBe(2);
    expect(broken.verify.mock.calls.map(call => (call as unknown[])[1])).toEqual(["claim"]);
    // Chrome policy still applies when Chrome is selected alongside Computer.
    const denied = await run(config, { allowedTools: ["Read"], disallowedTools: [] });
    await expect(denied.result).rejects.toMatchObject({ code: "browser_binding_failed" });
    expect(denied.verify.mock.calls.map(call => (call as unknown[])[1])).toEqual(["claim"]);
  });

  it("gives children the built-in server only from an admitted foreground parent or a configured non-web parent", async () => {
    const runs: RuntimeRunOptions[] = [];
    const runtime = { run: vi.fn(async (_prompt: string, options: RuntimeRunOptions) => { runs.push(options); return { text: "ok" }; }) } as never;
    const deps = { runtime, baseModel: config.runtime.model };
    const child = async (exposure: "configured" | "admitted" | "withheld" | undefined, detached = false) => {
      const options = buildSubagentsOptions(config, deps, undefined, exposure === undefined ? undefined : () => exposure)!;
      expect(await dispatch(options.subagents, detached ? { detached: true } : {})).toMatchObject({ delivery: "delivered" });
      return Object.keys(runs.at(-1)!.mcpServers!);
    };
    expect(await child(undefined)).toEqual(["computer-use"]);
    expect(await child("configured")).toEqual(["computer-use"]);
    expect(await child("admitted")).toEqual(["computer-use"]);
    expect(await child("admitted", true)).toEqual([]);
    expect(await child("withheld")).toEqual([]);
    // The per-request extension reads the parent's exposure lazily, when the child starts.
    let current: "admitted" | "withheld" = "withheld";
    const extension = createSubagentsRuntimeExtension(config, deps, undefined, () => current);
    const built = (await extension({ request: { conversationId: "web:t", userMessage: "", abortSignal: new AbortController().signal }, runId: "r", context: {} as never }))
      .runtimeOptions!.subagents as RuntimeSubagentsOptions;
    current = "admitted";
    expect(await dispatch(built)).toMatchObject({ delivery: "delivered" });
    expect(Object.keys(runs.at(-1)!.mcpServers!)).toEqual(["computer-use"]);
  });

  it("keeps plain requests working when a desktop profile's driver is missing; only a child that would receive it refuses", async () => {
    const missing = { ...config, tools: { ...config.tools, computerUse: { backend: "cua-driver" as const, command: join(dir, "absent") } } } as MonoAgentConfig;
    const runs: RuntimeRunOptions[] = [];
    const runtime = { run: vi.fn(async (_prompt: string, options: RuntimeRunOptions) => { runs.push(options); return { text: "ok" }; }) } as never;
    const deps = { runtime, baseModel: missing.runtime.model, runtimeForModel: primaryFixture(runtime, async () => true) };
    let current: "admitted" | "withheld" | "configured" = "withheld";
    const extension = createSubagentsRuntimeExtension(missing, deps, undefined, () => current);
    const plain = { request: { conversationId: "web:t", userMessage: "Hello", abortSignal: new AbortController().signal }, runId: "r", context: {} as never };
    // Building the request's options (every plain web turn) no longer throws.
    const built = (await extension(plain)).runtimeOptions!.subagents as RuntimeSubagentsOptions;
    expect(built.definitions![0]!.grant.native?.mcpServers).toEqual(["computer-use"]);
    const instance = { id: "i-1", sessionId: "s-1", sessionsRoot: dir, incarnation: "fictional", turnToken: "turn", fresh: true, turns: 0 };
    expect(await dispatch(built)).toMatchObject({ delivery: "delivered" });
    expect(runs.at(-1)!.mcpServers).toEqual({});
    // Refuse the missing driver before either stateless or primary-only dispatch.
    for (const exposure of ["admitted", "configured"] as const) {
      current = exposure;
      const count = runs.length;
      for (const request of [{}, { instance }]) {
        expect(await dispatch(built, request)).toMatchObject({ delivery: "not_delivered", failure: {
          kind: "refused", message: expect.stringContaining("needs computer use, but the cua-driver executable was not found"),
        } });
      }
      expect(runs).toHaveLength(count);
    }
    current = "withheld";
    await dispatch(built, { instance });
    expect(runs).toHaveLength(2);
    expect(runs.at(-1)!.mcpServers).toEqual({});
    // A truly unknown custom name is still a configuration error.
    const unknownJson = join(dir, "unknown.json");
    await writeFile(unknownJson, JSON.stringify({ runtime: { model: "openai:gpt-5.5" }, context: { identityPath: "IDENTITY.md" },
      tools: { computerUse: { backend: "cua-driver", command: join(dir, "absent") } },
      subagents: { enabled: true, definitions: { version: 2, profiles: [
        { name: "odd", description: "Unknown server", prompt: "Help.", native: { mcpServers: ["example-unknown"] } },
      ] } } }));
    const unknown = await loadMonoAgentConfig({ cwd: dir, jsonPath: unknownJson });
    await expect(createSubagentsRuntimeExtension(unknown, deps, undefined, () => "withheld")(plain)).rejects.toThrow(/references MCP server "example-unknown"/u);
    // A substituted role at dispatch cannot inherit the original grant.
    const before = runs.length;
    const definition = { ...built.definitions![0]!, name: "odd" };
    expect(await dispatch(built, { definition, instance })).toMatchObject({ delivery: "not_delivered", failure: { kind: "refused" } });
    expect(runs).toHaveLength(before);
  });
});
