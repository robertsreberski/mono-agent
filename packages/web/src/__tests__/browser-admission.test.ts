import { once } from "node:events";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { Response as ExpressResponse } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserDispatch } from "../browser-admission.js";
import { BrowserRelay } from "../browser-relay/relay.js";
import { WebService } from "../service.js";
import { browserInstance, browserScope } from "./browser-dispatch.js";
import { fakeDiscoveredAgent, operatorFetch, temporaryRoot } from "./helpers.js";

const roots: string[] = [];
const services: WebService[] = [];
const relays: BrowserRelay[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const service of services.splice(0)) await service.stop();
  for (const relay of relays.splice(0)) relay.stop();
  for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true });
});
function connected() {
  const relay = new BrowserRelay({ assertTurn() {}, assertShare() {}, group: () => ({ title: "Example" }), onStatus() {} });
  relays.push(relay);
  relay.attachExtension({ send() {}, close() {} }, "0.0.0-test");
  return relay;
}
const sourceId = "agent-one";
const positive = () => ({ text: "Review the example", browserMode: "shared" as const, submissionId: crypto.randomUUID() });
async function setup(streamUploads = false) {
  const root = await temporaryRoot();
  roots.push(root);
  const turns: Record<string, unknown>[] = [];
  let agent = fakeDiscoveredAgent();
  let other: typeof agent | undefined;
  let probe: "normal" | "old" | "failed" = "normal";
  let release!: () => void;
  const stalled = new Promise<void>(resolve => { release = resolve; });
  const ordinary = operatorFetch({ browserInstance, onTurn: body => turns.push(body), turns: () => new ReadableStream<Uint8Array>() });
  const options = {
    stateDir: join(root, "state"), discoveryIntervalMs: 0, purgeIntervalMs: 0,
    discoverImpl: async () => other ? [agent, other] : [agent],
    fetchImpl: (async (input, init) => {
      if (String(input).includes(":45125/")) await stalled;
      if (String(input).endsWith("/v1/info")) {
        if (probe === "failed") throw new Error("offline");
        const info = await (await ordinary(input, init)).json() as { capabilities: Record<string, unknown> };
        info.capabilities.browserReadiness = info.capabilities.browserIntent;
        if (streamUploads) info.capabilities.uploadStreams = { version: 1 };
        if (probe === "old") info.capabilities = {};
        return Response.json(info);
      }
      if (streamUploads && String(input).endsWith("/v1/upload-turns")) {
        turns.push(JSON.parse(String(init?.body)));
        return new Response(new ReadableStream({ start(controller) {
          init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
        } }), { headers: { "content-type": "application/x-ndjson" } });
      }
      return ordinary(input, init);
    }) as typeof fetch,
  };
  const open = async () => {
    const service = await WebService.create(options);
    services.push(service);
    service.setBrowserRelay(connected());
    return service;
  };
  const service = await open();
  const thread = service.createThread(sourceId);
  return { service, thread, turns, open, release, stall: (next: typeof probe) => {
    probe = next;
    other = fakeDiscoveredAgent({ baseUrl: "http://127.0.0.1:45125/gui", source: { ...agent.source, sourceId: "another" } });
  }, replace: (replacement: typeof agent) => { agent = replacement; } };
}

describe("positive browser lifecycle", () => {
  it("bounds a hung pre-bind operation independently of its eventual settlement and revokes partial grants", async () => {
    vi.useFakeTimers();
    const relay = connected();
    const controller = new AbortController();
    const dispatch = new BrowserDispatch({ sourceId, threadId: "thread", mode: "shared", generation: "one", instance: browserInstance },
      "turn", "message", controller, relay);
    const scope = { ...dispatch.send(), threadId: "thread", turnId: "turn", userMessageId: "message" };
    dispatch.confirm({ ...scope, phase: "claim" });
    const grant = dispatch.mint({ ...scope, client: "commands" });
    let release!: () => void;
    const admission = dispatch.wait(new Promise<void>(resolve => { release = resolve; }));
    const refused = expect(admission).rejects.toMatchObject({ code: "browser_binding_failed" });
    await vi.advanceTimersByTimeAsync(15_001);
    await refused;
    expect(controller.signal.aborted).toBe(true);
    expect(relay.hasGrant(grant.capability)).toBe(false);
    release();
    expect(() => dispatch.mint({ ...scope, client: "tool" })).toThrow();
    expect(() => dispatch.confirm({ ...scope, phase: "bind" })).toThrow();
  });

  it("revokes a held file pull and frees its slot when manual browser admission times out", async () => {
    const { service, thread, turns } = await setup(true);
    const stage = async () => {
      const { id } = service.createUpload({ name: "archive", sizeBytes: 3 });
      await writeFile(service.store.attachmentPath(service.storedAttachment(id)), "abc", { mode: 0o600 });
      service.completeUpload(id, 3);
      return id;
    };
    const first = await stage(), retry = await stage();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    service.submit(thread.id, { ...positive(), browserMode: "isolated", attachmentIds: [first] }, browserInstance);
    await vi.advanceTimersByTimeAsync(0);
    const scope = browserScope(turns[0]!);
    const dispatch = service.browserDispatch({ ...scope });
    dispatch.confirm({ ...scope, phase: "claim" });

    // Materialization comes before bind. Backpressure the real file pipeline
    // so the receiver cannot acknowledge the bundle while the clock advances.
    const { instance, threadId, turnId, userMessageId } = scope;
    const pull = { instance, threadId, turnId, userMessageId, sourceId, grant: turns[0]!.uploadGrant };
    const sink = Object.assign(new PassThrough({ highWaterMark: 1 }), { setHeader() {}, setTimeout() {}, json() {} });
    const response = sink as unknown as ExpressResponse;
    await service.serveUploads({ ...pull, index: -1 }, response);
    const readable = once(sink, "readable");
    const transfer = service.serveUploads({ ...pull, index: 0 }, response);
    await readable;
    await vi.advanceTimersByTimeAsync(14_999);
    expect(dispatch.live).toBe(true);
    expect(sink.destroyed).toBe(false);
    const aborted = expect(transfer).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(1);
    await aborted;
    expect(sink.destroyed).toBe(true);
    expect(() => dispatch.confirm({ ...scope, phase: "bind" })).toThrow();
    await expect(service.serveUploads({ ...pull, index: 1 }, response)).rejects.toThrow("No active upload");
    expect(service.store.activeTurn(threadId)).toBeUndefined();
    expect(JSON.stringify(service.thread(threadId))).toContain("browser_binding_failed");
    expect(turns).toHaveLength(1);

    await service.startTurn(threadId, { attachmentIds: [retry] });
    await vi.advanceTimersByTimeAsync(0);
    expect(turns).toHaveLength(2);
    expect(turns[1]!.browserIntent).toBeUndefined();
    expect(turns[1]!.uploadGrant).toEqual(expect.any(String));
    expect(turns[1]!.uploadGrant).not.toBe(pull.grant);
    await service.cancelTurn(threadId);
  });

  it("does not run the admission deadline against an already bound turn", async () => {
    vi.useFakeTimers();
    const dispatch = new BrowserDispatch({ sourceId, threadId: "thread", mode: "isolated", generation: "one", instance: browserInstance },
      "turn", "message", new AbortController(), connected());
    const scope = { ...dispatch.send(), threadId: "thread", turnId: "turn", userMessageId: "message" };
    dispatch.confirm({ ...scope, phase: "claim" });
    dispatch.confirm({ ...scope, phase: "bind" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(dispatch.live).toBe(true);
    dispatch.close();
  });

  it("revalidates after asynchronous preparation and never sends to a replaced process", async () => {
    const { service, thread, turns, replace } = await setup();
    const file = service.createUpload({ name: "example.txt", contentType: "text/plain", sizeBytes: 3 });
    await writeFile(service.store.attachmentPath(service.storedAttachment(file.id)), "abc", { mode: 0o600 });
    service.completeUpload(file.id, 3);
    let release!: () => void;
    const preparation = new Promise<void>(resolve => { release = resolve; });
    const prepare = vi.spyOn(service as unknown as { toAgentAttachment(): Promise<unknown> }, "toAgentAttachment")
      .mockImplementationOnce(async () => { await preparation; return {}; });
    service.submit(thread.id, { ...positive(), attachmentIds: [file.id] }, browserInstance);
    await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
    replace(fakeDiscoveredAgent({ source: { ...fakeDiscoveredAgent().source, pid: 987 } }));
    await service.refreshAgents();
    release();
    await vi.waitFor(() => expect(service.store.activeTurn(thread.id)).toBeUndefined());
    expect(turns).toEqual([]);
    expect(JSON.stringify(service.thread(thread.id))).toContain("browser_binding_failed");
    expect(() => service.submit(thread.id, positive(), browserInstance)).toThrow();
  });

  it("invalidates a claimed turn and its queue when the endpoint changes even with matching public ids", async () => {
    const { service, thread, turns, replace } = await setup();
    service.submit(thread.id, positive(), browserInstance);
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const scope = browserScope(turns[0]!);
    const dispatch = service.browserDispatch({ ...scope });
    dispatch.confirm({ ...scope, phase: "claim" });
    service.submit(thread.id, positive(), browserInstance);
    replace(fakeDiscoveredAgent({ baseUrl: "http://127.0.0.1:45010/gui" }));
    await service.refreshAgents();
    expect(() => dispatch.mint({ ...scope, client: "commands" })).toThrow();
    await vi.waitFor(() => expect(JSON.stringify(service.thread(thread.id))).toContain("browser_generation_changed"));
    expect(turns).toHaveLength(1);
  });

  it.each(["missing", "stopped", "moved", "old", "failed"])("withdraws stale authority before other probes finish (%s)", async kind => {
    const { service, thread, turns, replace, stall, release } = await setup();
    service.submit(thread.id, positive(), browserInstance);
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const scope = browserScope(turns[0]!);
    const dispatch = service.browserDispatch({ ...scope });
    dispatch.confirm({ ...scope, phase: "claim" });
    dispatch.mint({ ...scope, client: "commands" });
    dispatch.mint({ ...scope, client: "tool" });
    service.submit(thread.id, positive(), browserInstance);
    stall(kind === "old" || kind === "failed" ? kind : "normal");
    if (kind === "missing") replace({ source: fakeDiscoveredAgent().source });
    if (kind === "stopped") replace(fakeDiscoveredAgent({ source: { ...fakeDiscoveredAgent().source, status: "stopped" } }));
    if (kind === "moved") replace(fakeDiscoveredAgent({ baseUrl: "http://127.0.0.1:45124/gui" }));
    const refreshing = service.refreshAgents();
    try {
      await vi.waitFor(() => expect(dispatch.live).toBe(false));
      expect(() => dispatch.confirm({ ...scope, phase: "bind" })).toThrow();
      expect(() => service.browserDispatch({ ...scope })).toThrow();
      expect(() => service.submit(thread.id, positive(), browserInstance)).toThrow();
      await expect(service.browserReadiness(sourceId, browserInstance, new AbortController().signal))
        .rejects.toMatchObject({ code: "agent_generation_changed" });
      expect(JSON.stringify(service.thread(thread.id))).toContain("browser_generation_changed");
      expect(turns).toHaveLength(1);
    } finally { release(); await refreshing; }
  });

  it.each([true, false])("preserves no-replay process loss and accurate action warnings (bound=%s)", async bound => {
    const { service, thread, turns, replace } = await setup();
    service.submit(thread.id, positive(), browserInstance);
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const scope = browserScope(turns[0]!);
    const dispatch = service.browserDispatch({ ...scope });
    dispatch.confirm({ ...scope, phase: "claim" });
    if (bound) {
      dispatch.mint({ ...scope, client: "commands" });
      dispatch.mint({ ...scope, client: "tool" });
      dispatch.confirm({ ...scope, phase: "bind" });
    }
    replace(fakeDiscoveredAgent({ source: { ...fakeDiscoveredAgent().source, pid: 987 } }));
    await service.refreshAgents();
    const evidence = JSON.stringify(service.thread(thread.id));
    expect(evidence).toContain("not replayed");
    expect(evidence.includes("may already have run")).toBe(bound);
    expect(turns).toHaveLength(1);
  });

  it("fails a durable queued positive once after restart; replay returns only its original receipt", async () => {
    const { service, thread, turns, open } = await setup();
    service.submit(thread.id, positive(), browserInstance);
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const queued = positive();
    const receipt = service.submit(thread.id, queued, browserInstance);
    await service.stop();
    const restarted = await open();
    await vi.waitFor(() => expect(JSON.stringify(restarted.thread(thread.id))).toContain("browser_generation_changed"));
    expect(restarted.submit(thread.id, queued, browserInstance)).toMatchObject({ submissionId: receipt.submissionId, outcome: receipt.outcome });
    expect(turns).toHaveLength(1);
    expect(restarted.store.activeTurn(thread.id)).toBeUndefined();
  });
});
