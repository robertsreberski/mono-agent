import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createConversationResponder } from "@mono-agent/conversation";
import type { MonoAgentConfig } from "@mono-agent/config";
import type { RuntimeRunOptions, RuntimeResult } from "@mono-agent/turn/host/types";
import { startTuiAdapter } from "@mono-agent/channel-operator";

import { loadAppCoreConfig } from "../composition/app-config.js";
import { createConfiguredConversationHarness } from "../composition/configured-agent.js";

// JSON-configured agents that omit runtime.session.root get a durable
// provider-session store at <cwd>/.mono-agent/sessions; this exercises the real
// config loader and configured composition with a scripted runtime.

type Call = RuntimeRunOptions & {
  readonly sessionId?: string;
  readonly sessionsRoot?: string;
  readonly manualCompaction?: boolean;
  readonly messages?: readonly unknown[];
  readonly sessionTurn?: { readonly baseRevision?: number };
};

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "default-sessions-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

function scriptedRuntime(calls: Call[]) {
  return {
    async run(_prompt: string, options: RuntimeRunOptions): Promise<RuntimeResult> {
      const call = options as Call;
      calls.push(call);
      if (call.manualCompaction === true) {
        return { providerSessionId: call.sessionId as string, manualCompaction: {
          status: "succeeded", trigger: "manual", operationId: "fictional-compaction", tokensBefore: 1000,
          tokensAfter: 300, tokenCountsExact: false,
        } } as RuntimeResult;
      }
      return { text: "Fictional answer.", providerSessionId: call.sessionId as string };
    },
    async syncSession() { return true; },
    async refreshSession() {},
    async retireDurableSession() {},
    async invalidateSession() { return true; },
    async disposeSession() { return true; },
  };
}

async function loadFrom(session?: Record<string, unknown>): Promise<MonoAgentConfig> {
  await writeFile(join(dir, "IDENTITY.md"), "You are a fictional test agent.");
  const configPath = join(dir, "mono-agent.config.json");
  await writeFile(configPath, JSON.stringify({
    runtime: { model: "anthropic:claude-sonnet-4-6", ...(session === undefined ? {} : { session }) },
    context: { identityPath: "./IDENTITY.md" },
    tools: { allowedTools: [], disallowedTools: [] },
  }));
  return await loadAppCoreConfig({ cwd: dir, configPath, env: {} });
}

async function turn(config: MonoAgentConfig, calls: Call[], text: string) {
  const harness = await createConfiguredConversationHarness({ config, cwd: dir, runtime: scriptedRuntime(calls) });
  try {
    await createConversationResponder({ harness }).respond(
      { conversationId: "web:thread", text, abortSignal: new AbortController().signal }, { append: async () => {} });
    return typeof harness.compactConversation;
  } finally {
    await harness.dispose?.();
  }
}

describe("default durable sessions for JSON-configured continuous agents", () => {
  it("resumes the same provider session across a restart and compacts through the operator", async () => {
    const config = await loadFrom();
    const root = join(dir, ".mono-agent", "sessions");
    expect(config.runtime.session).toMatchObject({ mode: "continuous", root, implicitRoot: true });
    const calls: Call[] = [];
    expect(await turn(config, calls, "Fictional first message.")).toBe("function");
    // A fresh harness from the same JSON stands in for a process restart.
    const restarted = await createConfiguredConversationHarness({ config, cwd: dir, runtime: scriptedRuntime(calls) });
    let operator: Awaited<ReturnType<typeof startTuiAdapter>> | undefined;
    try {
      const responder = createConversationResponder({ harness: restarted });
      await responder.respond({ conversationId: "web:thread", text: "Fictional second message.",
        abortSignal: new AbortController().signal }, { append: async () => {} });
      operator = await startTuiAdapter({ host: "127.0.0.1", port: 0, responder });
      const info = await (await fetch(operator.infoUrl)).json() as { capabilities: { manualCompaction?: unknown } };
      expect(info.capabilities.manualCompaction).toEqual({ version: 1, progress: 1 });
      const compacted = await fetch(`${operator.baseUrl}/v1/conversations/${encodeURIComponent("web:thread")}/compact`,
        { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(compacted.status).toBe(200);
      expect(await compacted.json()).toMatchObject({ status: "succeeded", trigger: "manual", operationId: "fictional-compaction" });
    } finally {
      await operator?.stop();
      await restarted.dispose?.();
    }
    expect(calls.map((call) => call.manualCompaction === true)).toEqual([false, false, true]);
    expect(calls.every((call) => call.sessionsRoot === root)).toBe(true);
    expect(new Set(calls.map((call) => call.sessionId)).size).toBe(1);
    expect(calls.map((call) => call.sessionTurn?.baseRevision)).toEqual([0, 1, 2]);
  });

  it("upgrades an agent with prior in-memory history without a provider journal", async () => {
    const before: Call[] = [];
    expect(await turn(await loadFrom({ root: false }), before, "Fictional message before the upgrade.")).toBe("undefined");
    expect(before[0]?.sessionsRoot).toBeUndefined();
    await expect(lstat(join(dir, ".mono-agent", "sessions"))).rejects.toMatchObject({ code: "ENOENT" });

    const after: Call[] = [];
    expect(await turn(await loadFrom(), after, "Fictional message after the upgrade.")).toBe("function");
    expect(after[0]?.sessionsRoot).toBe(join(dir, ".mono-agent", "sessions"));
    // Canonical history from the in-memory era seeds the first durable turn.
    expect(after[0]?.messages?.length).toBeGreaterThan(before[0]?.messages?.length ?? 0);
    expect(JSON.stringify(after[0]?.messages)).toContain("Fictional message before the upgrade.");
  });

  it("keeps per-message mode and an explicit false opt-out memory-only", async () => {
    for (const session of [{ root: false }, { mode: "per-message" }]) {
      const calls: Call[] = [];
      const config = await loadFrom(session);
      expect(config.runtime.session.root).toBeUndefined();
      expect(await turn(config, calls, "Fictional message.")).toBe("undefined");
      expect(calls[0]?.sessionsRoot).toBeUndefined();
    }
  });

  it("creates an absent default store owner-only at startup and accepts a real populated store", async () => {
    const root = join(dir, ".mono-agent", "sessions");
    const config = await loadFrom();
    const calls: Call[] = [];
    const harness = await createConfiguredConversationHarness({ config, cwd: dir, runtime: scriptedRuntime(calls) });
    await harness.dispose?.();
    expect((await lstat(root)).mode & 0o777).toBe(0o700);
    expect(await readdir(root)).toEqual([]);
    const { JsonlSessionRepo } = await import("@mono-agent/turn/engine");
    const repo = new JsonlSessionRepo({ sessionsRoot: root });
    const session = await repo.create({ id: "fictional-populated" });
    await session.appendMessage({ role: "user", content: "Fictional request.", timestamp: 1 });
    await session.sync(); await session.close(); await repo.close();
    expect(await turn(config, calls, "Fictional message.")).toBe("function");
  });

  it.each(["notes.txt", "journals/notes.txt"])("refuses a session-store-shaped default root that also holds %s", async (entry) => {
    const root = join(dir, ".mono-agent", "sessions");
    const { JsonlSessionRepo } = await import("@mono-agent/turn/engine");
    const repo = new JsonlSessionRepo({ sessionsRoot: root });
    const session = await repo.create({ id: "fictional-populated" });
    await session.appendMessage({ role: "user", content: "Fictional request.", timestamp: 1 });
    await session.sync(); await session.close(); await repo.close();
    await writeFile(join(root, entry), "Fictional operator notes.");
    const config = await loadFrom();
    await expect(createConfiguredConversationHarness({ config, cwd: dir, runtime: scriptedRuntime([]) })).rejects.toMatchObject({
      details: { reason: "default_root_unsafe" },
    });
    expect(await readFile(join(root, entry), "utf8")).toBe("Fictional operator notes.");
  });

  it("refuses to start on an unrecognized default directory and leaves it untouched", async () => {
    const root = join(dir, ".mono-agent", "sessions");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "notes.txt"), "Fictional operator notes.");
    const config = await loadFrom();
    const calls: Call[] = [];
    await expect(createConfiguredConversationHarness({ config, cwd: dir, runtime: scriptedRuntime(calls) })).rejects.toMatchObject({
      code: "invalid_json", details: { path: "runtime.session.root", reason: "default_root_unsafe" },
    });
    expect(calls).toEqual([]);
    expect(await readdir(root)).toEqual(["notes.txt"]);
    expect(await readFile(join(root, "notes.txt"), "utf8")).toBe("Fictional operator notes.");
    // The same directory named explicitly keeps the existing adoption semantics.
    const explicit = await loadFrom({ root: "./.mono-agent/sessions" });
    expect(explicit.runtime.session).not.toHaveProperty("implicitRoot");
    expect(await turn(explicit, calls, "Fictional message.")).toBe("function");
  });
});
