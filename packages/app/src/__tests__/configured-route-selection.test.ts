import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { resolveJsonMonoAgentConfig } from "@mono-agent/config";
import type { ConversationHistoryStore, ConversationHistoryTurnInspection } from "@mono-agent/conversation";
import { parseMonoRuntimeModelReference } from "@mono-agent/turn/host/config";
import { createConfiguredAgentResponderForApp } from "../composition/configured-agent.js";
import type { ConfiguredAgentResponderOptions } from "../composition/configured-agent-options.js";
import { createConfiguredAgentRuntimeForApp } from "../composition/configured-runtime.js";
import { expectedSessionModel, sessionRuntimeSelection } from "../composition/configured-session-model.js";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const conversationId = "web:fictional-route";
const cleared = { customProvider: null, customModel: null, modelCapabilities: null, isPrivateProvider: null };

type ProvidersJson = NonNullable<Parameters<typeof resolveJsonMonoAgentConfig>[0]["json"]["providers"]>;
/** One durable agent root; each open() is a new host over the same files. */
async function fixture(model: string, providers: ProvidersJson, primaryAttempts = 2) {
  const root = await mkdtemp(join(tmpdir(), "configured-route-")); cleanup.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "IDENTITY.md"), "Use fictional examples.");
  const config = resolveJsonMonoAgentConfig({ cwd: root, json: {
    runtime: { model, retry: { primaryAttempts }, session: { mode: "continuous", root: "native", rollover: "none" } }, providers,
    context: { identityPath: "IDENTITY.md" }, tools: { allowedTools: [] }, artifacts: { dir: "artifacts" },
  } });
  const pending = join(root, "history", ".pending-turns");
  async function open(options: Pick<ConfiguredAgentResponderOptions, "runtimeOptions" | "runtimeOptionsForRequest" | "runtimeOptionsForManualCompaction">) {
    const runtime = createConfiguredAgentRuntimeForApp({ config, cwd: root });
    const inspect = runtime.reconcileSessionTurn!.bind(runtime);
    const reconcile = vi.fn(inspect); runtime.reconcileSessionTurn = reconcile;
    const run = vi.spyOn(runtime, "run");
    let store!: ConversationHistoryStore;
    const responder = await createConfiguredAgentResponderForApp({ config, cwd: root, runtime, ...options },
      { wrapHistoryStore: value => { store = value; return value; } });
    const close = async () => { await (responder as typeof responder & { dispose(): Promise<void> }).dispose(); };
    cleanup.push(close);
    const send = async () => await responder.respond({ conversationId, text: "Fictional question.",
      abortSignal: new AbortController().signal, metadata: {} }, { append: async () => {} });
    return { inspect, reconcile, run, responder, send, close, store: () => store };
  }
  return { config, open, pending };
}

it("recovers a pinned raw model after restart under an unchanged configured endpoint, without replay", async () => {
  const f = await fixture("private:base", { private: { type: "openai_compat", baseUrl: "http://127.0.0.1:1/v1" } });
  const local = fauxProvider({ provider: "private", api: "openai-responses", models: [{ id: "base" }], tokensPerSecond: 1_000_000 });
  const models = createModels(); models.setProvider(local.provider);
  local.setResponses([fauxAssistantMessage("Fictional pinned answer.")]);
  const old = await f.open({ runtimeOptions: { piResolvedModels: models, compaction: { enabled: false } },
    runtimeOptionsForRequest: () => ({ runtimeOptions: { piResolvedModel: local.getModel() } }) });
  // Interrupt settlement after a completed native seal; the request pin is gone after restart.
  old.reconcile.mockImplementation(request => old.inspect({ ...request, expectedModel: { provider: "fictional-other", id: "base" } }));
  await expect(old.send()).rejects.toThrow();
  await old.close();
  const [name] = await readdir(f.pending);
  const payload = JSON.parse(await readFile(join(f.pending, name!), "utf8"));
  expect(payload).toMatchObject({ disposition: "failed", identity: { modelKey: "private:base", runtimeSelection: "direct" } });

  const host = await f.open({ runtimeOptions: { compaction: { enabled: false } } });
  expect(await host.store().recoverProviderSessionTurn!(conversationId)).toMatchObject({ status: "recovered", outcome: "failed" });
  expect(host.reconcile).toHaveBeenCalledOnce();
  expect(host.reconcile.mock.calls[0]![0].expectedModel).toEqual({ provider: "private", id: "base" });
  expect(await host.reconcile.mock.results[0]!.value).toMatchObject({ status: "matched", seal: { outcome: "completed" } });
  expect(await host.store().recoverProviderSessionTurn!(conversationId)).toEqual({ status: "clean" });
  expect(host.run).not.toHaveBeenCalled();
  expect(await readdir(f.pending)).toEqual([]);
});

it("settles manual compaction under its own endpoint override that clears a shadowing local provider", async () => {
  // A configured local endpoint reuses a built-in provider id; both turn kinds explicitly clear it.
  // Static route: the fallback router would re-derive the configured endpoint for every attempt.
  const f = await fixture("openai:gpt-6-luna", { openai: { type: "openai_compat", baseUrl: "http://127.0.0.1:1/v1" } }, 1);
  const builtin = fauxProvider({ provider: "openai", api: "openai-responses", models: [{ id: "gpt-6-luna" }], tokensPerSecond: 1_000_000 });
  const models = createModels(); models.setProvider(builtin.provider);
  builtin.setResponses([fauxAssistantMessage("Fictional built-in answer."), fauxAssistantMessage("Fictional summary.")]);
  const manual = vi.fn(async () => cleared);
  const host = await f.open({ runtimeOptions: { piResolvedModels: models, compaction: { enabled: false } },
    runtimeOptionsForRequest: () => ({ runtimeOptions: cleared }), runtimeOptionsForManualCompaction: manual });
  expect((await host.send()).text).toBe("Fictional built-in answer.");
  expect((await host.responder.compactConversation!(conversationId)).status).not.toBe("failed");
  expect(manual).toHaveBeenCalledOnce();
  expect(host.reconcile.mock.calls.map(([request]) => [request.purpose, request.expectedModel])).toEqual(
    ["execution", "compaction"].map(purpose => [purpose, { provider: "openai", id: "gpt-6-luna" }]));
  for (const result of host.reconcile.mock.results) expect(await result.value).toMatchObject({ status: "matched" });
  expect(await readdir(f.pending)).toEqual([]);
});

describe("configured session route selection", () => {
  const config = (routed = false) => resolveJsonMonoAgentConfig({ cwd: "/fictional", json: {
    runtime: { model: "harbor:small", retry: { primaryAttempts: routed ? 2 : 1 } },
    providers: { harbor: { type: "openai_compat", baseUrl: "http://127.0.0.1:2345" } },
    context: { identityPath: "IDENTITY.md" }, tools: { allowedTools: [] }, artifacts: { dir: "artifacts" },
  } });
  const harbor = { id: "harbor" };
  const select = (runtimeOptions: Record<string, unknown>, routed = false, modelKey = "harbor:small") =>
    sessionRuntimeSelection(config(routed))({ purpose: "execution", modelKey, runtimeOptions });
  const inspection = (runtimeSelection?: string, modelKey = "harbor:small") =>
    ({ modelKey, ...(runtimeSelection === undefined ? {} : { runtimeSelection }) }) as ConversationHistoryTurnInspection;
  const expected = (request: ConversationHistoryTurnInspection, defaults: Record<string, unknown> = {}, routed = false) =>
    expectedSessionModel(request, config(routed), parseMonoRuntimeModelReference("harbor:small"), defaults);

  it("selects from the effective endpoint and pin, and from configuration when routed", () => {
    expect(select({ customProvider: harbor })).toBe("custom");
    expect(select({})).toBe("direct");
    expect(select({ customProvider: harbor, piResolvedModel: { provider: "harbor", id: "small" } })).toBe("direct");
    expect(select({ customProvider: { id: "other" } })).toBe("direct");
    expect(select({}, true)).toBe("custom");
    expect(select({ customProvider: harbor }, true, "openai:gpt-6-luna")).toBe("direct");
  });

  it("projects exactly one native identity per bound selection and fails closed on unknown values", () => {
    expect(expected(inspection("custom"))).toEqual({ provider: "agent-harbor", id: "small", api: "openai-completions" });
    expect(expected(inspection("direct"))).toEqual({ provider: "harbor", id: "small" });
    expect(expected(inspection("custom", "openai:gpt-6-luna"))).toEqual({ provider: "agent-openai", id: "gpt-6-luna", api: "openai-completions" });
    for (const value of ["other", "agent-harbor", "Custom"]) expect(() => expected(inspection(value))).toThrow("Unknown durable runtime selection");
  });

  it("derives legacy records from the static configuration that owned them", () => {
    expect(expected(inspection())).toEqual({ provider: "harbor", id: "small" });
    expect(expected(inspection(), { customProvider: harbor })).toEqual({ provider: "agent-harbor", id: "small", api: "openai-completions" });
    expect(expected(inspection(), {}, true)).toEqual({ provider: "agent-harbor", id: "small", api: "openai-completions" });
    expect(expected(inspection(undefined, "openai:gpt-6-luna"), { customProvider: harbor })).toEqual({ provider: "openai", id: "gpt-6-luna" });
  });
});
