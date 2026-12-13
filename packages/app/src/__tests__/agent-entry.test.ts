import { chmod, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentEntryScope } from "@mono-agent/channel-operator";
import { loadMonoAgentConfig, type MonoAgentConfig } from "@mono-agent/config";
import type { ConversationHarnessRuntimeOptionsInput } from "@mono-agent/conversation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { browserTurnOperator, computerEntryArmed, computerExposure, takeAgentEntry, type AgentEntryVerify } from "../channels/browser-intent.js";
import { createAgentEntryRuntimeExtension } from "../request-tools/agent-entry.js";
import { createComputerUseRuntimeExtension } from "../request-tools/computer-use.js";
import { trustedTestScratch } from "./trusted-test-scratch.js";

// Fictional agent, thread and driver; nothing here starts a desktop or browser.
let dir: string;
let config: MonoAgentConfig;
beforeEach(async () => {
  dir = trustedTestScratch("agent-entry-");
  const command = join(dir, "cua-driver");
  await writeFile(command, `#!${process.execPath}\nprocess.exit(0);\n`);
  await chmod(command, 0o755);
  const jsonPath = join(dir, "config.json");
  await writeFile(jsonPath, JSON.stringify({ runtime: { model: "openai:gpt-5.5" }, context: { identityPath: "IDENTITY.md" },
    tools: { allowedTools: ["*"], computerUse: { backend: "cua-driver", command } } }));
  config = await loadMonoAgentConfig({ cwd: dir, jsonPath });
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const scope: AgentEntryScope = { version: 1, computer: true, browser: "isolated", sourceId: "agent-one", instance: "instance-one",
  entryId: "E".repeat(43), threadId: "thread1abcdef", turnId: "turn-1", userMessageId: "message-1" };
const metadataFor = (extra: Record<string, unknown> = {}) => ({ source: "web", web: { threadId: scope.threadId, turnId: scope.turnId,
  userMessageId: scope.userMessageId, ownerText: "Tidy the example notes", agentEntry: { schema: 1, browser: "isolated", computer: true }, ...extra } });
const input = (metadata: Record<string, unknown>, extra: Record<string, unknown> = {}): ConversationHarnessRuntimeOptionsInput => ({
  request: { conversationId: `web:${scope.threadId}`, userMessage: "Tidy the example notes", abortSignal: new AbortController().signal, metadata, ...extra },
  runId: "run", context: {} as never,
} as never);
const operator = (verify: AgentEntryVerify, configured = true) => browserTurnOperator(scope.sourceId, async () => {}, { configured }, { verify });

describe("agent entry arming", () => {
  it("claims once with the exact scope, takes once for the exact metadata object, and never wraps a guard of its own", async () => {
    const verify = vi.fn<AgentEntryVerify>(async () => {});
    const metadata = metadataFor();
    let inner: unknown;
    await operator(verify).runWeb!(metadata, () => operator(verify).arm!(scope, metadata, async () => {
      // A rebuilt object carrying the same hint gets nothing.
      expect(takeAgentEntry({ ...metadata }, scope.sourceId, `web:${scope.threadId}`)).toBeUndefined();
      expect(computerEntryArmed(metadata)).toBe(true);
      // The web marker stays: desktop exposure is still withheld for the turn.
      expect(computerExposure({ source: "tui" })).toBe("withheld");
      inner = takeAgentEntry(metadata, scope.sourceId, `web:${scope.threadId}`);
      expect(takeAgentEntry(metadata, scope.sourceId, `web:${scope.threadId}`)).toBeUndefined();
      return "done";
    }, () => undefined));
    expect(verify).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledWith(scope, { phase: "claim" });
    expect(inner).toMatchObject({ scope, offered: new Set(["browser", "computer"]) });
    expect(computerEntryArmed(metadata)).toBe(false);
  });

  it("refuses a duplicate or foreign envelope before the request runs", async () => {
    const metadata = metadataFor();
    const respond = vi.fn(async () => "ran");
    const op = operator(async () => {});
    await expect(op.arm!({ ...scope, sourceId: "other" }, metadata, respond, () => undefined)).rejects.toMatchObject({ code: "browser_binding_failed" });
    await op.arm!(scope, metadata, async () => {
      await expect(op.arm!(scope, metadata, respond, () => undefined)).rejects.toMatchObject({ code: "browser_binding_failed" });
      return "outer";
    }, () => undefined);
    expect(respond).not.toHaveBeenCalled();
  });

  it("runs an unconfirmed or unconfigured neutral request without the capability and says why", async () => {
    const metadata = metadataFor();
    const unavailable: string[] = [];
    const op = browserTurnOperator(scope.sourceId, async () => {}, { configured: false }, { verify: async () => { throw new Error("fictional"); }, onUnavailable: reason => unavailable.push(reason) });
    const extension = createAgentEntryRuntimeExtension({ sourceId: scope.sourceId, config, policy: config.tools });
    const result = await op.arm!(scope, metadata, async () => await extension(input(metadata)), () => undefined);
    expect(result).toEqual({ runtimeOptions: { hostCapabilities: {
      "computer-use": { available: false, reason: "desktop_control_not_configured" },
      Browser: { available: false, reason: "agent_entry_unavailable" },
    } } });
    expect(unavailable).toEqual(["agent_entry_unavailable"]);
  });

  it.each([
    ["a continuation", { continuation: { kind: "fictional" } }, undefined],
    ["a policy replacement", {}, { toolPolicyOverride: { allowedTools: [] } }],
  ])("declares nothing for %s", async (_label, extra, overlay) => {
    const metadata = metadataFor();
    const extension = createAgentEntryRuntimeExtension({ sourceId: scope.sourceId, config, policy: config.tools });
    const result = await operator(async () => {}).arm!(scope, metadata, async () => await extension(input(metadata, extra), overlay as never), () => undefined);
    expect(result.runtimeOptions).not.toHaveProperty("mcpServers");
    expect(result.runtimeOptions).not.toHaveProperty("lazyBuiltinComputerUse");
    expect(result.runtimeOptions?.hostCapabilities).toEqual({ "computer-use": { available: false, reason: "agent_entry_unavailable" }, Browser: { available: false, reason: "agent_entry_unavailable" } });
  });

  it("declares the lazy desktop binding and isolated Browser without starting either, and keeps the unselected fact off", async () => {
    const metadata = metadataFor();
    const steps: string[] = [];
    const extension = createAgentEntryRuntimeExtension({ sourceId: scope.sourceId, config, policy: config.tools, workspace: dir });
    const exposure = createComputerUseRuntimeExtension({ config });
    const result = await operator(async (_scope, step) => { steps.push(step.phase); }).arm!(scope, metadata, async () => {
      expect(exposure(input(metadata))).toEqual({});
      return await extension(input(metadata));
    }, () => undefined);
    try {
      expect(steps).toEqual(["claim"]);
      expect(Object.keys(result.runtimeOptions!.mcpServers as object)).toEqual(["mono-agent-shared-browser"]);
      expect(result.runtimeOptions!.lazyBuiltinComputerUse).toEqual({ kind: "lazy-mcp-binding" });
      // The binding is inert: no command, path or spec travels with it.
      expect(JSON.stringify(result.runtimeOptions!.lazyBuiltinComputerUse)).not.toContain("cua-driver");
      expect(result.runtimeOptions!.hostCapabilities).toEqual({
        "computer-use": { available: true, reason: "starts_on_first_use" },
        Browser: { available: true, reason: "starts_on_first_use" },
      });
    } finally { await result.cleanup?.(); }
  });

  it("honours a static deny for the desktop pair and a policy without Browser", async () => {
    const metadata = metadataFor();
    const extension = createAgentEntryRuntimeExtension({ sourceId: scope.sourceId, config,
      policy: { allowedTools: ["Bash"], disallowedTools: ["mcp__computer-use__*"] } });
    const result = await operator(async () => {}).arm!(scope, metadata, async () => await extension(input(metadata)), () => undefined);
    expect(result.runtimeOptions).toEqual({ hostCapabilities: {
      "computer-use": { available: false, reason: "tool_policy" },
      Browser: { available: false, reason: "tool_policy" },
    } });
  });

  it("starts each capability once, gates every action and treats a refused step as final", async () => {
    const metadata = metadataFor();
    const steps: string[] = [];
    let refuse = "";
    let entered = 0;
    await operator(async (_scope, step) => {
      const name = "capability" in step ? `${step.phase}:${step.capability}` : step.phase;
      steps.push(name);
      if (name === refuse) throw new Error("fictional refusal");
    }).arm!(scope, metadata, async () => {
      const handle = takeAgentEntry(metadata, scope.sourceId, `web:${scope.threadId}`);
      if (!handle || !("enter" in handle)) throw new Error("expected a handle");
      const signal = new AbortController().signal;
      await expect(handle.gate("computer", signal)).rejects.toMatchObject({ code: "agent_entry_ended" });
      await handle.enter("computer", signal);
      await handle.bind("computer", signal);
      // A second activation (a retry attempt) is refused and leaves the running one alone.
      await expect(handle.enter("computer", signal)).rejects.toMatchObject({ code: "agent_entry_ended" });
      await handle.gate("computer", signal);
      refuse = "use:computer";
      await expect(handle.gate("computer", signal)).rejects.toMatchObject({ code: "agent_entry_ended" });
      await expect(handle.enter("computer", signal)).rejects.toMatchObject({ code: "agent_entry_ended" });
      await expect(handle.gate("computer", signal)).rejects.toMatchObject({ code: "agent_entry_ended" });
      // Concurrent first calls start the browser once.
      const both = await Promise.allSettled([handle.enter("browser", signal), handle.enter("browser", signal)]);
      expect(both.map(item => item.status)).toEqual(["fulfilled", "rejected"]);
      handle.abandon("browser");
      handle.abandon("browser");
      return "done";
    }, () => { entered += 1; });
    expect(entered).toBe(2);
    // A refused gate ends the capability and tells the console, once.
    expect(steps).toEqual(["claim", "activate:computer", "bind:computer", "use:computer", "use:computer", "abandon:computer", "activate:browser", "abandon:browser"]);
  });

  it.each([
    ["a wake or trigger", { trigger: { kind: "wake" } }, {}],
    ["a cron run", {}, { cron: { jobId: "fictional" } }],
    ["a webhook run", {}, { webhook: { name: "fictional" } }],
    ["another message of the thread", { userMessageId: "message-other" }, {}],
  ])("gives %s nothing, even armed on its own metadata", async (_label, web, top) => {
    const metadata = { ...metadataFor(web), ...top };
    const verify = vi.fn<AgentEntryVerify>(async () => {});
    await operator(verify).arm!(scope, metadata, async () => {
      expect(takeAgentEntry(metadata, scope.sourceId, `web:${scope.threadId}`)).toBeUndefined();
      expect(computerEntryArmed({ ...metadata })).toBe(false);
      return "done";
    }, () => undefined);
    expect(verify.mock.calls.map(([, step]) => step.phase)).toEqual(["claim"]);
  });

  it.each([
    ["the acknowledgement of an accepted bind is lost", "lost"],
    ["the attempt is cancelled after the console accepted bind", "abort"],
  ])("ends access and tells the console when %s, with no retry", async (_label, mode) => {
    const metadata = metadataFor();
    const steps: string[] = [];
    const controller = new AbortController();
    await operator(async (_scope, step) => {
      const name = "capability" in step ? `${step.phase}:${step.capability}` : step.phase;
      steps.push(name);
      if (name === "bind:computer") {
        if (mode === "lost") throw new Error("fictional socket hang up");
        controller.abort(new Error("fictional cancel"));
      }
    }).arm!(scope, metadata, async () => {
      const handle = takeAgentEntry(metadata, scope.sourceId, `web:${scope.threadId}`);
      if (!handle || !("enter" in handle)) throw new Error("expected a handle");
      await handle.enter("computer", controller.signal);
      await expect(handle.bind("computer", controller.signal)).rejects.toThrow(mode === "lost" ? /not available for the rest/u : /fictional cancel/u);
      await expect(handle.gate("computer", new AbortController().signal)).rejects.toMatchObject({ code: "agent_entry_ended" });
      await expect(handle.enter("computer", new AbortController().signal)).rejects.toMatchObject({ code: "agent_entry_ended" });
      return "done";
    }, () => undefined);
    expect(steps).toEqual(["claim", "activate:computer", "bind:computer", "abandon:computer"]);
  });
});
