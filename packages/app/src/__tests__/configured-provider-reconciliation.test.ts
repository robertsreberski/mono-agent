import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resolveJsonMonoAgentConfig } from "@mono-agent/config";
import type { ConversationHistoryStore } from "@mono-agent/conversation";
import { createConfiguredAgentResponderForApp } from "../composition/configured-agent.js";
import { createConfiguredAgentRuntimeForApp } from "../composition/configured-runtime.js";
import { createRequestModelOverrideRuntimeExtension } from "../composition/request-model-override.js";

const cleanup: (() => Promise<unknown>)[] = [];

/** A store from before durable runtime selections: turns record none. */
function withoutRuntimeSelection(store: ConversationHistoryStore): ConversationHistoryStore {
  const hide = <T extends object>(target: T, key: PropertyKey, replace: (value: never) => unknown) => new Proxy(target, {
    get: (object, name) => name === key ? replace(Reflect.get(object, name, object) as never) : Reflect.get(object, name, object),
  });
  return hide(store, "beginProviderSessionTurn", (begin: ConversationHistoryStore["beginProviderSessionTurn"]) => begin === undefined ? undefined
    : async (...args: Parameters<NonNullable<typeof begin>>) => {
      const turn = await begin.apply(store, args);
      return turn.reconciliation === undefined ? turn : hide(turn, "reconciliation", (reconciliation: object) => hide(reconciliation, "bindRuntimeSelection", () => undefined));
    });
}
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals();
});

const conversationId = "web:fictional-thread";
const model = "lmstudio:harbor:small";
const answer = "Fictional answer.";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "configured-provider-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "IDENTITY.md"), "Use fictional examples.");
  const history = join(root, "history"), pending = join(history, ".pending-turns");
  const record = async () => {
    const name = (await readdir(history)).find(file => file.endsWith(".history.json"))!;
    return JSON.parse(await readFile(join(history, name), "utf8"));
  };
  // Replace only the wire. The configured route, Pi model, sessions, native
  // journal, matcher and canonical history all run without a model fixture.
  const fetch = vi.fn(async (_url: unknown, _options: RequestInit) => {
    const frames = [
      { id: "fixture", choices: [{ index: 0, delta: { role: "assistant", content: answer }, finish_reason: null }] },
      { id: "fixture", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ];
    return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } });
  });
  vi.stubGlobal("fetch", fetch);
  async function open(primary = model, primaryAttempts = 1, legacy = false) {
    const config = resolveJsonMonoAgentConfig({ cwd: root, json: {
      runtime: { model: primary, retry: { primaryAttempts }, session: { mode: "continuous", root: "native", rollover: "none" } },
      providers: { lmstudio: { type: "lmstudio", baseUrl: "http://127.0.0.1:1234" },
        harbor: { type: "openai_compat", baseUrl: "http://127.0.0.1:2345" } },
      context: { identityPath: "IDENTITY.md" }, tools: { allowedTools: [] }, artifacts: { dir: "artifacts" },
    } });
    const runtime = createConfiguredAgentRuntimeForApp({ config, cwd: root });
    const inspect = runtime.reconcileSessionTurn!.bind(runtime);
    const reconcile = vi.fn(inspect);
    runtime.reconcileSessionTurn = reconcile;
    const run = vi.spyOn(runtime, "run");
    const override = createRequestModelOverrideRuntimeExtension({ baseModel: config.runtime.model, localProviders: config.providers!.local! });
    let store!: ConversationHistoryStore;
    const responder = await createConfiguredAgentResponderForApp({ config, cwd: root, runtime,
      runtimeOptions: { piMaxRetries: 0, piRequestRetryBudgetMs: 0 }, runtimeOptionsForRequest: override,
    }, { wrapHistoryStore: value => { store = legacy ? withoutRuntimeSelection(value) : value; return store; } });
    const close = async () => { await (responder as typeof responder & { dispose(): Promise<void> }).dispose(); };
    cleanup.push(close);
    const send = async (selected?: string) => await responder.respond({ conversationId, text: "Fictional question.",
      abortSignal: new AbortController().signal, metadata: { web: { model: selected } } }, { append: async () => {} });
    return { inspect, reconcile, run, responder, send, close, store };
  }
  return { open, fetch, record, pending };
}

it.each([["static", 1], ["routed", 2]] as const)("settles a %s LM Studio turn and manual compaction under the public model key", async (_route, attempts) => {
  const f = await fixture(), host = await f.open(model, attempts);
  expect((await host.send()).text).toBe(answer);
  expect(f.fetch).toHaveBeenCalledOnce();
  expect(String(f.fetch.mock.calls[0]![0])).toBe("http://127.0.0.1:1234/v1/chat/completions");
  expect(JSON.parse(String(f.fetch.mock.calls[0]![1].body)).model).toBe("harbor:small");
  const before = await f.record();
  expect(before).toMatchObject({ providerSession: { modelKey: model, revision: 1 }, lastCommit: { outcome: "completed", journalId: expect.any(String) } });
  expect(before.messages).toMatchObject([{ role: "user" }, { role: "assistant", content: answer }]);
  expect((await host.responder.compactConversation!(conversationId)).status).not.toBe("failed");
  expect(host.reconcile.mock.calls.map(([request]) => [request.purpose, request.expectedModel])).toEqual(["execution", "compaction"]
    .map(purpose => [purpose, { provider: "agent-lmstudio", id: "harbor:small", api: "openai-completions" }]));
  const after = await f.record();
  expect(after.messages).toEqual(before.messages);
  expect(after.providerSession).toEqual({ ...before.providerSession, revision: 2 });
  expect(await readdir(f.pending)).toEqual([]);
});

it("uses the selected custom endpoint, not the default provider with the same model id", async () => {
  const f = await fixture(), host = await f.open();
  expect((await host.send("harbor:harbor:small")).text).toBe(answer);
  expect(String(f.fetch.mock.calls[0]![0])).toBe("http://127.0.0.1:2345/v1/chat/completions");
  expect((await f.record()).providerSession.modelKey).toBe("harbor:harbor:small");
  expect(await readdir(f.pending)).toEqual([]);
});

it.each([["selected", false], ["legacy", true]] as const)("recovers a %s failed host claim over a completed native seal exactly once without replay", async (_record, legacy) => {
  const f = await fixture(), old = await f.open(model, 1, legacy);
  // Reproduce the old host's raw-provider expectation against real native evidence.
  old.reconcile.mockImplementation(request => old.inspect({ ...request, expectedModel: { provider: "lmstudio", id: "harbor:small" } }));
  await expect(old.send()).rejects.toThrow();
  expect(await old.reconcile.mock.results[0]!.value).toEqual({ status: "mismatch", reason: "model" });
  await old.close();
  const [name] = await readdir(f.pending);
  const payload = JSON.parse(await readFile(join(f.pending, name!), "utf8"));
  expect(payload).toMatchObject({ disposition: "failed", candidate: { outcome: "failed" }, identity: { modelKey: model } });
  expect(payload.identity.runtimeSelection).toBe(legacy ? undefined : "custom");

  const host = await f.open("harbor:harbor:small");
  const recover = () => host.store.recoverProviderSessionTurn!(conversationId);
  expect(await recover()).toMatchObject({ status: "recovered", outcome: "failed" });
  expect(await host.reconcile.mock.results[0]!.value).toMatchObject({ status: "matched", seal: { outcome: "completed", result: { text: answer } } });
  expect(host.reconcile.mock.calls[0]![0].expectedModel).toEqual({ provider: "agent-lmstudio", id: "harbor:small", api: "openai-completions" });
  const first = await f.record();
  expect(first.lastCommit).toMatchObject({ turnId: payload.identity.turnId, outcome: "failed", journalId: expect.any(String) });
  expect(first.messages).toMatchObject([{ role: "user" }, { role: "assistant", content: payload.candidate.text }]);
  expect(await recover()).toMatchObject({ status: "clean" });
  expect(await f.record()).toEqual(first);
  expect(await readdir(f.pending)).toEqual([]);
  expect(host.run).not.toHaveBeenCalled();
  expect(host.reconcile).toHaveBeenCalledOnce();
  expect(f.fetch).toHaveBeenCalledOnce();
  expect((await host.send(model)).text).toBe(answer);
  expect((await f.record()).messages).toHaveLength(4);
  expect(f.fetch).toHaveBeenCalledTimes(2);
});
