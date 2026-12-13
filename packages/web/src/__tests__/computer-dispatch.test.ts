import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { AgentRequestBase } from "@mono-agent/contracts";
import { startTuiAdapter, type BrowserTurnScope } from "@mono-agent/channel-operator";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BrowserDispatch } from "../browser-admission.js";
import { BrowserRelay } from "../browser-relay/relay.js";
import { confirmWebBrowserTurn, createWebSharedBrowserClient, deliverWebNotification } from "../notification-client.js";
import { startWebServer, type WebServerHandle } from "../server.js";
import { WebService } from "../service.js";
import { browserInstance, browserScope } from "./browser-dispatch.js";
import { fakeDiscoveredAgent, fakeProcessJob, operatorFetch, temporaryRoot } from "./helpers.js";

// Use Computer reuses the one-shot positive dispatch. Fictional agent and text only.
const roots: string[] = [];
const servers: WebServerHandle[] = [];
const services: WebService[] = [];
const held: ReadableStreamDefaultController<Uint8Array>[] = [];
afterEach(async () => {
  for (const stream of held.splice(0)) { try { stream.close(); } catch { /* finished */ } }
  for (const service of services.splice(0)) await service.stop();
  await Promise.all(servers.splice(0).map(async server => server.stop()));
  for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true });
});

async function start(options: { operator?: string; computer?: () => { configured: boolean } | undefined } = {}) {
  const root = await temporaryRoot();
  roots.push(root);
  const staticDir = join(root, "static");
  await mkdir(staticDir, { recursive: true });
  await writeFile(join(staticDir, "index.html"), "<!doctype html><title>web</title>");
  const turnBodies: Record<string, unknown>[] = [];
  const steers: unknown[] = [];
  const handle = await startWebServer({
    host: "127.0.0.1", port: 0, stateDir: join(root, "state"), staticDir, discoveryIntervalMs: 0, purgeIntervalMs: 0,
    discoverImpl: async () => [options.operator ? fakeDiscoveredAgent({ baseUrl: options.operator,
      source: { ...fakeDiscoveredAgent().source, pid: process.pid, startedAt: new Date(performance.timeOrigin).toISOString() },
    }) : fakeDiscoveredAgent()],
    fetchImpl: options.operator ? fetch : operatorFetch({ browserInstance, supportsLiveInput: true, supportsLiveInputTargeting: true,
      computerUse: options.computer ?? (() => ({ configured: true })),
      onLiveInput: (_conversation, body) => { steers.push(body); return { status: "applied", runId: "ordinary" }; },
      onTurn: body => { turnBodies.push(body); },
      turns: () => new ReadableStream<Uint8Array>({ start(controller) { held.push(controller); } }),
    }),
  });
  servers.push(handle);
  return { handle, baseUrl: `http://127.0.0.1:${String(handle.port)}`, turnBodies, steers };
}
async function createThread(baseUrl: string): Promise<string> {
  const created = await fetch(`${baseUrl}/api/v1/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceId: "agent-one" }) });
  return ((await created.json()) as { thread: { id: string } }).thread.id;
}
function post(base: string, id: string, body: object, options: { instance?: string; route?: string } = {}) {
  return fetch(`${base}/api/v1/threads/${id}/${options.route ?? "composer-submissions"}`, {
    method: "POST", headers: { "content-type": "application/json", origin: base, "X-Mono-Browser-Instance": options.instance ?? browserInstance },
    body: JSON.stringify(body),
  });
}
const computer = (extra: object = {}) => ({ browserMode: "off", computerUse: true, text: "Open the example notes app", submissionId: crypto.randomUUID(), ...extra });
const detail = async (base: string, id: string) => (await fetch(`${base}/api/v1/threads/${id}`)).text();
const web = (body: Record<string, unknown> | undefined) => ((body?.metadata as Record<string, unknown> | undefined)?.web ?? {}) as Record<string, unknown>;
function finish(index: number, finalText = "Done") {
  const stream = held[index]!;
  stream.enqueue(new TextEncoder().encode(`${JSON.stringify({ kind: "finish", finalText })}\n`));
  stream.close();
}
async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting.");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

describe("Use Computer dispatch", () => {
  it("round trips a v2 Computer-only dispatch through a real operator without Chrome, a relay grant or a leaked proof", async () => {
    let stateDir = "";
    let seen: BrowserTurnScope | undefined;
    const respond = vi.fn(async (_input: AgentRequestBase) => ({ text: "Desktop step verified" }));
    const operator = await startTuiAdapter({ port: 0, responder: { respond }, browserIntent: {
      sourceId: "agent-one", computerUse: { configured: true }, async run(scope, metadata, run) {
        seen = scope;
        expect(JSON.stringify(metadata)).not.toContain(scope.dispatchId);
        // A Computer-only scope can never mint a browser grant.
        await confirmWebBrowserTurn(scope, "claim", { stateDir });
        await expect(createWebSharedBrowserClient({ ...scope, admission: scope }, { stateDir })).rejects.toMatchObject({ code: "browser_turn_refused" });
        await confirmWebBrowserTurn(scope, "bind", { stateDir });
        await expect(confirmWebBrowserTurn(scope, "bind", { stateDir })).rejects.toMatchObject({ code: "browser_turn_refused" });
        return run();
      },
    } });
    try {
      const { handle, baseUrl } = await start({ operator: operator.baseUrl });
      stateDir = handle.stateDir;
      const boot = await (await fetch(`${baseUrl}/api/v1/bootstrap`)).json() as { agents: { browserIntentInstance: string; computerUse?: unknown }[] };
      expect(boot.agents[0]!.computerUse).toEqual({ configured: true });
      const instance = boot.agents[0]!.browserIntentInstance;
      const id = await createThread(baseUrl);
      const response = await post(baseUrl, id, computer(), { instance });
      expect(response.status).toBe(202);
      await waitFor(async () => (await detail(baseUrl, id)).includes("Desktop step verified"));
      expect(seen).toMatchObject({ version: 2, computer: true, threadId: id });
      expect(seen).not.toHaveProperty("mode");
      const request = respond.mock.calls[0]![0];
      expect((request.metadata?.web as Record<string, unknown>).computerUse).toEqual({ schema: 1 });
      expect(request.metadata?.web).not.toHaveProperty("sharedBrowser");
      expect(JSON.stringify(request)).not.toContain(seen!.dispatchId);
      expect(await detail(baseUrl, id)).not.toContain(seen!.dispatchId);
    } finally { await operator.stop(); }
  });

  it("refuses an older agent, malformed values and non-composer routes without dispatching", async () => {
    const { baseUrl, turnBodies } = await start({ computer: () => undefined });
    const id = await createThread(baseUrl);
    // An older agent that does not advertise v2 never receives the selection.
    expect(await (await post(baseUrl, id, computer())).json()).toMatchObject({ error: { code: "computer_use_unavailable" } });
    for (const body of [computer({ computerUse: false }), computer({ computerUse: "yes" }), computer({ computerUse: { enabled: true } })]) {
      expect((await post(baseUrl, id, body)).status).toBe(400);
    }
    for (const route of ["turns", "submissions", "live-input"]) {
      expect((await post(baseUrl, id, { text: "Example", submissionId: crypto.randomUUID(), computerUse: true }, { route })).status).toBe(400);
    }
    expect(turnBodies).toHaveLength(0);
  });

  it("dispatches Computer-only as v2 with the configured agent, never steers it and keeps receipt identity", async () => {
    const { baseUrl, turnBodies, steers } = await start();
    const id = await createThread(baseUrl);
    expect((await post(baseUrl, id, computer(), { instance: "stale" })).status).toBe(409);
    const first = computer();
    const accepted = await post(baseUrl, id, first);
    expect(accepted.status).toBe(202);
    await waitFor(() => turnBodies.length === 1);
    expect(turnBodies[0]!.browserIntent).toMatchObject({ version: 2, computer: true, instance: browserInstance });
    expect(turnBodies[0]!.browserIntent).not.toHaveProperty("mode");
    expect(web(turnBodies[0])).toMatchObject({ computerUse: { schema: 1 } });
    expect(web(turnBodies[0])).not.toHaveProperty("sharedBrowser");
    // Replay is idempotent; the same ID with a different choice conflicts.
    expect(await (await post(baseUrl, id, first)).json()).toMatchObject({ submissionId: first.submissionId, outcome: "turn" });
    expect(await (await post(baseUrl, id, { ...first, computerUse: undefined })).json()).toMatchObject({ error: { code: "submission_conflict" } });
    // Either side using Computer queues instead of steering.
    expect(await (await post(baseUrl, id, { browserMode: "off", text: "Plain follow-up", submissionId: crypto.randomUUID() })).json())
      .toMatchObject({ outcome: "live-input" });
    expect(await (await post(baseUrl, id, { text: "Typed follow-up" }, { route: "live-input" })).json()).toMatchObject({ disposition: "queued" });
    finish(0);
    await waitFor(() => turnBodies.length === 2);
    expect(turnBodies[1]).not.toHaveProperty("browserIntent");
    expect(web(turnBodies[1])).not.toHaveProperty("computerUse");
    expect(await (await post(baseUrl, id, computer())).json()).toMatchObject({ outcome: "live-input" });
    finish(1);
    await waitFor(() => turnBodies.length === 3);
    finish(2);
    await waitFor(() => turnBodies.length === 4);
    expect(turnBodies[3]!.browserIntent).toMatchObject({ version: 2, computer: true });
    expect(steers).toEqual([]);
  });

  it("delivers a process-job wake after a Computer turn as an unmarked follow-up without the selection", async () => {
    const { handle, baseUrl, turnBodies, steers } = await start();
    const id = await createThread(baseUrl);
    expect((await post(baseUrl, id, computer())).status).toBe(202);
    await waitFor(() => turnBodies.length === 1);
    const processJob = fakeProcessJob({ conversationId: `web:${id}`, state: "succeeded" });
    const wake = deliverWebNotification({
      sourceId: "agent-one", triggerKind: "job", deliveryKey: processJob.wake.deliveryKey, threadId: id, processJob,
      wakePrompt: "Inspect the completed worker result",
    }, { stateDir: handle.stateDir, timeoutMs: 3_000 });
    await waitFor(async () => (await detail(baseUrl, id)).includes(processJob.jobId));
    finish(0);
    await expect(wake).resolves.toMatchObject({ delivery: { delivered: true, disposition: "follow_up" } });
    expect(steers).toEqual([]);
    expect(turnBodies[1]).not.toHaveProperty("browserIntent");
    expect(web(turnBodies[1])).not.toHaveProperty("computerUse");
  });

});

describe("Use Computer dispatch state", () => {
  it("binds Computer-only after claim, combined shared only after both grants, and keeps v1 Chrome-only byte-identical", () => {
    const controller = new AbortController();
    const fence = { sourceId: "agent-one", threadId: "thread", computer: true as const, generation: "one", instance: browserInstance };
    const alone = new BrowserDispatch(fence, "turn", "message", controller, undefined);
    const intent = alone.send();
    expect(intent).toEqual({ version: 2, sourceId: "agent-one", instance: browserInstance, computer: true, dispatchId: intent.dispatchId });
    const scope = { ...intent, threadId: "thread", turnId: "turn", userMessageId: "message" };
    expect(() => alone.confirm({ ...scope, phase: "bind" })).toThrow();
    expect(alone.confirm({ ...scope, phase: "claim" })).toEqual({ version: 2, computer: true, dispatchId: intent.dispatchId, status: "confirmed", phase: "claim" });
    expect(() => alone.mint({ ...scope, client: "commands" })).toThrow();
    expect(() => alone.confirm({ ...scope, computer: undefined, phase: "bind" })).toThrow();
    expect(alone.confirm({ ...scope, phase: "bind" })).toMatchObject({ status: "confirmed", phase: "bind" });
    expect(alone.bound).toBe(true);
    const { computer: _computer, ...plain } = fence;
    const legacy = new BrowserDispatch({ ...plain, mode: "isolated" }, "turn", "message", new AbortController(), undefined);
    const v1 = legacy.send();
    expect(Object.keys(v1).sort()).toEqual(["dispatchId", "instance", "mode", "sourceId", "version"]);
    expect(v1.version).toBe(1);
    const legacyScope = { ...v1, threadId: "thread", turnId: "turn", userMessageId: "message" };
    expect(legacy.confirm({ ...legacyScope, phase: "claim" })).toEqual({ version: 1, mode: "isolated", dispatchId: v1.dispatchId, status: "confirmed", phase: "claim" });
  });

  it("binds a combined shared + Computer dispatch only after both Chrome grants, as one v2 scope", () => {
    const relay = new BrowserRelay({ assertTurn() {}, assertShare() {}, group: () => ({ title: "Example" }), onStatus() {} });
    relay.attachExtension({ send() {}, close() {} }, "0.0.0-test");
    try {
      const dispatch = new BrowserDispatch({ sourceId: "agent-one", threadId: "thread", mode: "shared", computer: true, generation: "one", instance: browserInstance },
        "turn", "message", new AbortController(), relay);
      const intent = dispatch.send();
      expect(intent).toMatchObject({ version: 2, mode: "shared", computer: true });
      const scope = { ...intent, threadId: "thread", turnId: "turn", userMessageId: "message" };
      expect(dispatch.confirm({ ...scope, phase: "claim" })).toEqual({ version: 2, mode: "shared", computer: true, dispatchId: intent.dispatchId, status: "confirmed", phase: "claim" });
      expect(() => dispatch.confirm({ ...scope, phase: "bind" })).toThrow();
      dispatch.mint({ ...scope, client: "commands" });
      expect(() => dispatch.confirm({ ...scope, phase: "bind" })).toThrow();
      dispatch.mint({ ...scope, client: "tool" });
      // Dropping the Computer half from the scope is a different dispatch.
      const { computer: _computer, ...browserOnly } = scope;
      expect(() => dispatch.confirm({ ...browserOnly, version: 1, phase: "bind" })).toThrow();
      expect(dispatch.confirm({ ...scope, phase: "bind" })).toMatchObject({ status: "confirmed", phase: "bind" });
      expect(dispatch.bound).toBe(true);
      dispatch.close();
    } finally { relay.stop(); }
  });

  it("refuses unconfigured agents and a queued Computer message once the agent stops offering it", async () => {
    const root = await temporaryRoot();
    roots.push(root);
    const turns: Record<string, unknown>[] = [];
    let advertised: { configured: boolean } | undefined = { configured: false };
    const service = await WebService.create({ stateDir: join(root, "state"), discoveryIntervalMs: 0, purgeIntervalMs: 0,
      discoverImpl: async () => [fakeDiscoveredAgent()],
      fetchImpl: operatorFetch({ browserInstance, computerUse: () => advertised, onTurn: body => turns.push(body),
        turns: () => new ReadableStream<Uint8Array>({ start(controller) { held.push(controller); } }) }) });
    services.push(service);
    const thread = service.createThread("agent-one");
    await vi.waitFor(async () => expect((await service.bootstrap()).agents[0]?.computerUse).toEqual({ configured: false }));
    expect(() => service.submit(thread.id, computer() as never, browserInstance)).toThrow(expect.objectContaining({ code: "computer_use_unavailable" }));
    advertised = { configured: true };
    await service.refreshAgents();
    service.submit(thread.id, { browserMode: "off", text: "Plain start", submissionId: crypto.randomUUID() } as never, browserInstance);
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(service.submit(thread.id, computer() as never, browserInstance)).toMatchObject({ outcome: "live-input" });
    advertised = undefined;
    await service.refreshAgents();
    finish(0);
    await vi.waitFor(() => expect(JSON.stringify(service.thread(thread.id))).toContain("computer_use_changed"));
    expect(turns).toHaveLength(1);
  });

  it("names both selections when a combined Chrome + Computer message is refused at send or fails while queued", async () => {
    const root = await temporaryRoot();
    roots.push(root);
    const turns: Record<string, unknown>[] = [];
    let advertised: { configured: boolean } | undefined = { configured: true };
    const service = await WebService.create({ stateDir: join(root, "state"), discoveryIntervalMs: 0, purgeIntervalMs: 0,
      discoverImpl: async () => [fakeDiscoveredAgent()],
      fetchImpl: operatorFetch({ browserInstance, computerUse: () => advertised, onTurn: body => turns.push(body),
        turns: () => new ReadableStream<Uint8Array>({ start(controller) { held.push(controller); } }) }) });
    services.push(service);
    const relay = new BrowserRelay({ assertTurn() {}, assertShare() {}, group: () => ({ title: "Example" }), onStatus() {} });
    // Each extension connection is a new Chrome generation.
    const attach = () => { relay.attachExtension({ send() {}, close() {} }, "0.0.0-test"); };
    try {
      attach();
      service.setBrowserRelay(relay);
      const thread = service.createThread("agent-one");
      await vi.waitFor(async () => expect((await service.bootstrap()).agents[0]?.computerUse).toEqual({ configured: true }));
      const combined = () => computer({ browserMode: "shared" }) as never;
      // At send: the desktop half changed, but the refusal must not blame only the browser.
      advertised = undefined;
      await service.refreshAgents();
      expect(() => service.submit(thread.id, combined(), browserInstance)).toThrow(expect.objectContaining({
        code: "browser_binding_failed", message: expect.stringContaining("Browser and desktop access") }));
      advertised = { configured: true };
      await service.refreshAgents();
      // Queued: the Chrome generation changed, and the failure must not blame only the desktop.
      service.submit(thread.id, { browserMode: "off", text: "Plain start", submissionId: crypto.randomUUID() } as never, browserInstance);
      await vi.waitFor(() => expect(turns).toHaveLength(1));
      const queued = combined();
      const receipt = service.submit(thread.id, queued, browserInstance);
      expect(receipt).toMatchObject({ outcome: "live-input" });
      attach();
      finish(0);
      await vi.waitFor(() => expect(JSON.stringify(service.thread(thread.id))).toContain("computer_use_changed"));
      expect(JSON.stringify(service.thread(thread.id))).toContain("The browser connection, the agent or its desktop control changed");
      expect(service.submit(thread.id, queued, browserInstance)).toMatchObject({ submissionId: receipt.submissionId, outcome: receipt.outcome });
      expect(turns).toHaveLength(1);
    } finally { relay.stop(); }
  });

  it("fails a durable queued Computer message once after a console restart; the stored choice never grants it", async () => {
    const root = await temporaryRoot();
    roots.push(root);
    const turns: Record<string, unknown>[] = [];
    const ordinary = operatorFetch({ browserInstance, computerUse: { configured: true }, onTurn: body => turns.push(body), turns: () => new ReadableStream<Uint8Array>() });
    const options = { stateDir: join(root, "state"), discoveryIntervalMs: 0, purgeIntervalMs: 0,
      discoverImpl: async () => [fakeDiscoveredAgent()], fetchImpl: ordinary };
    const service = await WebService.create(options);
    services.push(service);
    const thread = service.createThread("agent-one");
    await vi.waitFor(async () => expect((await service.bootstrap()).agents[0]?.computerUse).toEqual({ configured: true }));
    service.submit(thread.id, { ...computer(), browserMode: "off" } as never, browserInstance);
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const queued = { ...computer(), browserMode: "off" } as never;
    const receipt = service.submit(thread.id, queued, browserInstance);
    await service.stop();
    const restarted = await WebService.create(options);
    services.push(restarted);
    await vi.waitFor(() => expect(JSON.stringify(restarted.thread(thread.id))).toContain("computer_use_changed"));
    expect(restarted.submit(thread.id, queued, browserInstance)).toMatchObject({ submissionId: receipt.submissionId, outcome: receipt.outcome });
    expect(turns).toHaveLength(1);
    expect(browserScope(turns[0]!)).toMatchObject({ version: 2, computer: true });
  });
});
