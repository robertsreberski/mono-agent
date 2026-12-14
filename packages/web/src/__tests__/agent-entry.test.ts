import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { AgentEntryScope } from "@mono-agent/channel-operator/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentEntry } from "../agent-entry.js";
import { BrowserRelay } from "../browser-relay/relay.js";
import { confirmWebAgentEntry } from "../notification-client.js";
import { startWebServer, type WebServerHandle } from "../server.js";
import { WebService } from "../service.js";
import { browserInstance } from "./browser-dispatch.js";
import { fakeDiscoveredAgent, fakeProcessJob, operatorFetch, temporaryRoot } from "./helpers.js";

// Agent-started access: the browser and desktop control. Fictional agent and text only.
const roots: string[] = [];
const services: WebService[] = [];
const servers: WebServerHandle[] = [];
const relays: BrowserRelay[] = [];
const held: ReadableStreamDefaultController<Uint8Array>[] = [];
afterEach(async () => {
  for (const stream of held.splice(0)) { try { stream.close(); } catch { /* finished */ } }
  for (const service of services.splice(0)) await service.stop();
  await Promise.all(servers.splice(0).map(async server => server.stop()));
  for (const relay of relays.splice(0)) relay.stop();
  for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true });
});

const fence = { sourceId: "agent-one", threadId: "thread", instance: browserInstance, generation: "one", computer: true as const, browser: true as const };
const send = (extra: object = {}) => ({ browserMode: "off", text: "Tidy the example notes", submissionId: crypto.randomUUID(), ...extra });
const web = (body: Record<string, unknown> | undefined) => ((body?.metadata as Record<string, unknown> | undefined)?.web ?? {}) as Record<string, unknown>;
function scopeOf(body: Record<string, unknown>): AgentEntryScope {
  const { threadId, turnId, userMessageId } = web(body) as { threadId: string; turnId: string; userMessageId: string };
  return { ...(body.agentEntry as AgentEntryScope), threadId, turnId, userMessageId };
}
function finish(index: number, finalText = "Done") {
  const stream = held[index]!;
  stream.enqueue(new TextEncoder().encode(`${JSON.stringify({ kind: "finish", finalText })}\n`));
  stream.close();
}

describe("agent entry state", () => {
  it("claims once with its exact bits, then starts each capability once, and projects only what is starting or active", () => {
    const changes = vi.fn();
    let revision = 0;
    const entry = new AgentEntry(fence, "turn", "message", changes, () => ++revision);
    const intent = entry.send();
    expect(intent).toEqual({ version: 1, browser: "isolated", computer: true, sourceId: "agent-one", instance: browserInstance, entryId: intent.entryId });
    expect(entry.hint()).toEqual({ schema: 1, browser: "isolated", computer: true });
    expect(() => entry.send()).toThrow();
    const scope = { ...intent, threadId: "thread", turnId: "turn", userMessageId: "message" };
    const live = () => true;
    expect(() => entry.confirm({ ...scope, phase: "activate", capability: "computer" }, live)).toThrow();
    // Tampered bits never claim.
    expect(() => entry.confirm({ ...scope, browser: undefined, phase: "claim" }, live)).toThrow();
    expect(() => entry.confirm({ ...scope, computer: false, phase: "claim" }, live)).toThrow();
    expect(() => entry.confirm({ ...scope, phase: "claim", extra: true }, live)).toThrow();
    expect(entry.confirm({ ...scope, phase: "claim" }, live)).toEqual({ version: 1, status: "confirmed", phase: "claim", entryId: intent.entryId, browser: "isolated", computer: true });
    expect(() => entry.confirm({ ...scope, phase: "claim" }, live)).toThrow();
    expect(entry.projection()).toBeUndefined();
    expect(entry.started).toBe(false);

    expect(entry.confirm({ ...scope, phase: "activate", capability: "computer" }, live)).toMatchObject({ phase: "activate", capability: "computer" });
    expect(entry.projection()).toEqual({ turnId: "turn", revision: 1, computer: { state: "starting", origin: "agent" } });
    expect(entry.started).toBe(true);
    expect(() => entry.confirm({ ...scope, phase: "use", capability: "computer" }, live)).toThrow();
    // A refused step is final: the capability ended.
    expect(entry.projection()).toEqual({ turnId: "turn", revision: 2 });
    expect(() => entry.confirm({ ...scope, phase: "activate", capability: "computer" }, live)).toThrow();

    entry.confirm({ ...scope, phase: "activate", capability: "browser" }, live);
    entry.confirm({ ...scope, phase: "bind", capability: "browser" }, live);
    expect(entry.projection()).toEqual({ turnId: "turn", revision: 4, browser: { state: "active", origin: "agent" } });
    entry.confirm({ ...scope, phase: "use", capability: "browser" }, live);
    expect(() => entry.confirm({ ...scope, phase: "use", capability: "browser" }, () => false)).toThrow();
    expect(entry.projection()?.browser).toBeUndefined();
    expect(changes).toHaveBeenCalledTimes(5);
    entry.close();
    expect(() => entry.confirm({ ...scope, phase: "use", capability: "browser" }, live)).toThrow();
  });

  it("ends a start that does not finish in time, and lets Stop, an explicit Off, loss and close end it", () => {
    vi.useFakeTimers();
    try {
      const entry = new AgentEntry(fence, "turn", "message", () => undefined, (() => { let value = 0; return () => ++value; })());
      const scope = { ...entry.send(), threadId: "thread", turnId: "turn", userMessageId: "message" };
      const live = () => true;
      entry.confirm({ ...scope, phase: "claim" }, live);
      entry.confirm({ ...scope, phase: "activate", capability: "computer" }, live);
      vi.advanceTimersByTime(15_001);
      expect(entry.projection()?.computer).toBeUndefined();
      expect(() => entry.confirm({ ...scope, phase: "bind", capability: "computer" }, live)).toThrow();
      // Explicit Off refuses an unstarted capability; Stop on a started one.
      entry.deny("browser");
      expect(() => entry.confirm({ ...scope, phase: "activate", capability: "browser" }, live)).toThrow();
      expect(entry.stop("browser")).toBe(false);
    } finally { vi.useRealTimers(); }

    const { browser: _browser, ...computerOnly } = fence;
    const other = new AgentEntry(computerOnly, "turn", "message", () => undefined, () => 1);
    const scope = { ...other.send(), threadId: "thread", turnId: "turn", userMessageId: "message" };
    other.confirm({ ...scope, phase: "claim" }, () => true);
    expect(() => other.confirm({ ...scope, phase: "activate", capability: "browser" }, () => true)).toThrow();
    other.confirm({ ...scope, phase: "activate", capability: "computer" }, () => true);
    expect(other.stop("computer")).toBe(true);
    expect(other.stop("computer")).toBe(false);
    // Steering stays closed for the rest of the turn once something started, even after Stop.
    expect(other.started).toBe(true);
    expect(other.projection()?.computer).toBeUndefined();
    expect(() => other.confirm({ ...scope, phase: "bind", capability: "computer" }, () => true)).toThrow();
  });
});

describe("agent entry in the console", () => {
  async function start(options: { agentEntry?: () => boolean; extension?: boolean; chrome?: boolean; configured?: boolean } = {}) {
    const root = await temporaryRoot();
    roots.push(root);
    const turns: Record<string, unknown>[] = [];
    const steers: unknown[] = [];
    let entrySupport = options.agentEntry ?? (() => true);
    const service = await WebService.create({ stateDir: join(root, "state"), discoveryIntervalMs: 0, purgeIntervalMs: 0,
      discoverImpl: async () => [fakeDiscoveredAgent()],
      fetchImpl: operatorFetch({ browserInstance, computerUse: { configured: options.configured ?? true }, agentEntry: () => entrySupport(), chromeEntry: options.chrome === true,
        supportsLiveInput: true, supportsLiveInputTargeting: true,
        onLiveInput: (_conversation, body) => { steers.push(body); return { status: "applied", runId: "ordinary" }; },
        onTurn: body => turns.push(body),
        turns: () => new ReadableStream<Uint8Array>({ start(controller) { held.push(controller); } }) }) });
    services.push(service);
    if (options.extension !== false) {
      const relay = new BrowserRelay({ assertTurn() {}, assertShare() {}, group: () => ({ title: "Example" }), onStatus() {} });
      relay.attachExtension({ send() {}, close() {} }, "0.0.0-test");
      relays.push(relay);
      service.setBrowserRelay(relay);
    }
    await vi.waitFor(async () => expect((await service.bootstrap()).agents[0]?.browserIntentInstance).toBe(browserInstance));
    const thread = service.createThread("agent-one");
    const events: Array<{ type: string; agentAccess?: unknown }> = [];
    service.subscribe(event => {
      const payload = event.payload as { thread?: { id: string; agentAccess?: unknown } } | undefined;
      if (payload?.thread?.id === thread.id) events.push({ type: event.type, ...(payload.thread.agentAccess === undefined ? {} : { agentAccess: payload.thread.agentAccess }) });
    });
    return { service, thread, turns, steers, events, setSupport: (next: () => boolean) => { entrySupport = next; } };
  }
  const entryStep = (service: WebService, scope: AgentEntryScope, phase: string, capability?: string) =>
    service.agentEntryRequest({ ...scope, phase, ...(capability === undefined ? {} : { capability }) } as never);

  it("routes a job wake past a claimed but idle Chrome choice to its own unarmed follow-up", async () => {
    const { service, thread, turns, steers } = await start({ chrome: true });
    service.submit(thread.id, send({ agentEntry: { browser: "auto-with-chrome" } }) as never, browserInstance);
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const scope = scopeOf(turns[0]!);
    expect(scope).toMatchObject({ version: 2, browser: "choice" });
    entryStep(service, scope, "claim");
    const processJob = fakeProcessJob({ conversationId: `web:${thread.id}`, state: "succeeded" });
    const delivery = service.deliverNotification({ sourceId: "agent-one", triggerKind: "job", threadId: thread.id,
      deliveryKey: processJob.wake.deliveryKey, processJob, wakePrompt: "Inspect the completed example job" });
    await new Promise(resolve => setImmediate(resolve));
    expect(steers).toEqual([]);
    expect(turns).toHaveLength(1);
    finish(0);
    expect(await delivery).toMatchObject({ delivery: { delivered: true, disposition: "follow_up" } });
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    expect(turns[1]!.text).toContain("Inspect the completed example job");
    expect(turns[1]).not.toHaveProperty("agentEntry");
    expect(web(turns[1])).not.toHaveProperty("agentEntry");
    finish(1);
  });

  it.each(["stale running projection", "queue promotion"])("fences the accepted Chrome turn despite a %s and preserves later acceptances", async race => {
    const { service, thread, turns } = await start({ chrome: true });
    const submit = () => service.submit(thread.id, send({ agentEntry: { browser: "auto-with-chrome", computer: "auto" } }) as never, browserInstance);
    submit();
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const stale = scopeOf(turns[0]!);
    entryStep(service, stale, "claim");
    entryStep(service, stale, "activate", "computer");
    // The menu still shows A. If B queued, the Off request is in flight
    // while A settles. Otherwise B is a new send with an accepted receipt.
    const off = () => service.browserOff(thread.id);
    if (race === "queue promotion") expect(submit()).toMatchObject({ outcome: "live-input", reason: "closed_before_dispatch" });
    finish(0);
    if (race === "stale running projection") {
      await vi.waitFor(() => expect(service.thread(thread.id).thread.runState.status).not.toBe("running"));
      expect(submit()).toMatchObject({ outcome: "turn" });
    }
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    const current = scopeOf(turns[1]!);
    expect(current.browser).toBe("choice");
    expect(current.turnId).not.toBe(stale.turnId);
    entryStep(service, current, "claim");
    expect(service.stopAgentAccess(thread.id, stale.turnId, "browser").stopped).toBe(false);
    expect(off().stopped).toBe(true);
    expect(() => service.agentEntryRequest({ ...current, capability: "browser", phase: "activate", mode: "shared" })).toThrow();
    entryStep(service, current, "activate", "computer");
    entryStep(service, current, "bind", "computer");
    // A later message, e.g. from another window, keeps its own eligibility.
    expect(submit()).toMatchObject({ outcome: "live-input", reason: "closed_before_dispatch" });
    finish(1);
    await vi.waitFor(() => expect(turns).toHaveLength(3));
    const later = scopeOf(turns[2]!);
    entryStep(service, later, "claim");
    expect(service.agentEntryRequest({ ...later, capability: "browser", phase: "activate", mode: "shared" })).toMatchObject({ status: "confirmed" });
    finish(2);
  });

  it.each(["off", "message", "stop"])("limits queued neutral browser revocation to Browser Off in this thread (%s)", async action => {
    const { service, thread, turns } = await start({ chrome: true });
    const other = service.createThread("agent-one");
    const neutral = () => send({ agentEntry: { browser: "auto-with-chrome", computer: "auto" } });
    const startAndQueue = async (id: string, index: number) => {
      service.submit(id, neutral() as never, browserInstance);
      await vi.waitFor(() => expect(turns).toHaveLength(index + 1));
      const scope = scopeOf(turns[index]!);
      entryStep(service, scope, "claim");
      entryStep(service, scope, "activate", "computer");
      expect(service.submit(id, neutral() as never, browserInstance)).toMatchObject({ outcome: "live-input", reason: "closed_before_dispatch" });
      return scope;
    };
    const first = await startAndQueue(thread.id, 0);
    const second = await startAndQueue(other.id, 1);
    if (action === "message") service.submit(thread.id, send({ agentEntry: { browser: "off" } }) as never, browserInstance);
    else if (action === "off") {
      expect(service.browserOff(thread.id).stopped).toBe(true);
      expect(() => service.agentEntryRequest({ ...first, capability: "browser", phase: "activate", mode: "isolated" })).toThrow();
    } else expect(service.stopAgentAccess(thread.id, first.turnId, "browser").stopped).toBe(true);
    service.agentEntryRequest({ ...second, capability: "browser", phase: "activate", mode: "isolated" });
    finish(0);
    await vi.waitFor(() => expect(turns).toHaveLength(3));
    expect(turns[2]!.agentEntry).toMatchObject({ computer: true });
    if (action === "stop") expect(scopeOf(turns[2]!).browser).toBe("choice");
    else expect(turns[2]!.agentEntry).not.toHaveProperty("browser");
    finish(1);
    await vi.waitFor(() => expect(turns).toHaveLength(4));
    expect(scopeOf(turns[3]!)).toMatchObject({ browser: "choice", computer: true });
    finish(2); finish(3);
    if (action === "message") {
      await vi.waitFor(() => expect(turns).toHaveLength(5));
      expect(turns[4]).not.toHaveProperty("agentEntry");
      finish(4);
    }
  });

  it("does not upgrade old clients or stale instances, or target a replacement Chrome from the queue", async () => {
    const old = await start();
    const choice = () => send({ agentEntry: { browser: "auto-with-chrome" } });
    old.service.submit(old.thread.id, choice() as never, browserInstance);
    await vi.waitFor(() => expect(old.turns).toHaveLength(1));
    expect(old.turns[0]).not.toHaveProperty("agentEntry");
    finish(0);
    const { service, thread, turns } = await start({ chrome: true });
    service.submit(thread.id, send({ agentEntry: { browser: "auto" } }) as never, browserInstance);
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const first = scopeOf(turns[0]!);
    expect(first.browser).toBe("isolated");
    entryStep(service, first, "claim");
    entryStep(service, first, "activate", "browser");
    service.submit(thread.id, choice() as never, browserInstance);
    service.submit(thread.id, choice() as never, "stale");
    relays.at(-1)!.attachExtension({ send() {}, close() {} }, "0.0.0-new");
    finish(1);
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    expect(scopeOf(turns[1]!)).toMatchObject({ version: 1, browser: "isolated" });
    finish(2);
    await vi.waitFor(() => expect(turns).toHaveLength(3));
    expect(turns[2]).not.toHaveProperty("agentEntry");
    finish(3);
  });

  it("ends Chrome immediately on independent grant loss, not the computer or response", async () => {
    const { service, thread, turns } = await start({ chrome: true });
    service.submit(thread.id, send({ agentEntry: { browser: "auto-with-chrome", computer: "auto" } }) as never, browserInstance);
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const scope = scopeOf(turns[0]!);
    entryStep(service, scope, "claim");
    entryStep(service, scope, "activate", "computer");
    entryStep(service, scope, "bind", "computer");
    const browser = { ...scope, capability: "browser", mode: "shared" };
    service.agentEntryRequest({ ...browser, phase: "activate" });
    const grant = service.mintAgentEntry({ ...browser, client: "tool" });
    service.agentEntryRequest({ ...browser, phase: "bind" });
    relays.at(-1)!.revoke(grant.capability);
    expect(service.thread(thread.id).thread.agentAccess).toMatchObject({ browserEnd: { mode: "shared", reason: "unavailable" }, computer: { state: "active" } });
    expect(() => service.agentEntryRequest({ ...browser, phase: "use" })).toThrow();
    entryStep(service, scope, "use", "computer");
    finish(0);
  });

  it("allows an explicit isolated choice without granting Chrome, and does not switch on disconnect", async () => {
    const { service, thread, turns } = await start({ chrome: true });
    service.submit(thread.id, send({ agentEntry: { browser: "auto-with-chrome" } }) as never, browserInstance);
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const scope = scopeOf(turns[0]!);
    entryStep(service, scope, "claim");
    expect(() => entryStep(service, scope, "activate", "browser")).toThrow();
    const step = (phase: string, mode = "isolated") => service.agentEntryRequest({ ...scope, phase, capability: "browser", mode });
    step("activate");
    expect(() => service.mintAgentEntry({ ...scope, capability: "browser", mode: "shared", client: "tool" })).toThrow();
    expect(() => step("bind", "shared")).toThrow();
    step("bind");
    expect(service.thread(thread.id).thread.agentAccess?.browser?.state).toBe("active");
    relays.at(-1)!.attachExtension({ send() {}, close() {} }, "0.0.0-new");
    service.revalidateBrowserTurns();
    expect(step("use")).toMatchObject({ mode: "isolated" });
    finish(0);
  });

  it("arms only advertised, eligible neutral capabilities, with the exact envelope outside metadata", async () => {
    const { service, thread, turns } = await start();
    expect((await service.bootstrap()).agents[0]?.agentEntry).toEqual({ version: 1 });
    service.submit(thread.id, send({ agentEntry: { browser: "auto", computer: "auto" } }) as never, browserInstance);
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const envelope = turns[0]!.agentEntry as Record<string, unknown>;
    expect(envelope).toEqual({ version: 1, browser: "isolated", computer: true, sourceId: "agent-one", instance: browserInstance, entryId: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u) });
    expect(web(turns[0])).toMatchObject({ agentEntry: { schema: 1, browser: "isolated", computer: true } });
    expect(turns[0]).not.toHaveProperty("browserIntent");
    expect(JSON.stringify(turns[0]!.metadata)).not.toContain(envelope.entryId as string);
    expect(JSON.stringify(service.thread(thread.id))).not.toContain(envelope.entryId as string);
    finish(0);
  });

  it.each([
    ["an explicit Off", { browser: "off", computer: "off" }, {}],
    ["no request (older client)", undefined, {}],
    ["a stale instance", { computer: "auto" }, { instance: "stale" }],
  ])("sends %s unarmed, never refusing the message", async (_label, agentEntry, extra) => {
    const { service, thread, turns } = await start();
    const receipt = service.submit(thread.id, send(agentEntry === undefined ? {} : { agentEntry }) as never, (extra as { instance?: string }).instance ?? browserInstance);
    expect(receipt).toMatchObject({ outcome: "turn" });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0]).not.toHaveProperty("agentEntry");
    expect(web(turns[0])).not.toHaveProperty("agentEntry");
    finish(0);
  });

  it("drops capabilities the agent, setup or console cannot offer", async () => {
    const unsupported = await start({ agentEntry: () => false });
    unsupported.service.submit(unsupported.thread.id, send({ agentEntry: { computer: "auto", browser: "auto" } }) as never, browserInstance);
    await vi.waitFor(() => expect(unsupported.turns).toHaveLength(1));
    expect(unsupported.turns[0]).not.toHaveProperty("agentEntry");
    finish(0);
    // Unconfigured desktop and a console that never saw the extension: nothing to arm.
    const bare = await start({ configured: false, extension: false });
    bare.service.submit(bare.thread.id, send({ agentEntry: { computer: "auto", browser: "auto" } }) as never, browserInstance);
    await vi.waitFor(() => expect(bare.turns).toHaveLength(1));
    expect(bare.turns[0]).not.toHaveProperty("agentEntry");
  });

  it("refuses an overlapping or malformed request and keeps receipt identity by canonical scope", async () => {
    const { service, thread, turns } = await start();
    expect(() => service.submit(thread.id, send({ browserMode: "isolated", agentEntry: { browser: "auto" } }) as never, browserInstance)).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => service.submit(thread.id, send({ computerUse: true, agentEntry: { computer: "auto" } }) as never, browserInstance)).toThrow(expect.objectContaining({ status: 400 }));
    const first = send({ agentEntry: { computer: "auto", browser: "auto" } });
    expect(service.submit(thread.id, first as never, browserInstance)).toMatchObject({ outcome: "turn" });
    // Same scope in another key order: the receipt; another scope: a conflict.
    expect(service.submit(thread.id, { ...first, agentEntry: { browser: "auto", computer: "auto" } } as never, browserInstance)).toMatchObject({ outcome: "turn" });
    expect(() => service.submit(thread.id, { ...first, agentEntry: { computer: "off", browser: "auto" } } as never, browserInstance)).toThrow(expect.objectContaining({ code: "submission_conflict" }));
    expect(() => service.submit(thread.id, { ...first, agentEntry: undefined } as never, browserInstance)).toThrow(expect.objectContaining({ code: "submission_conflict" }));
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    finish(0);
  });

  it("projects starting and active before the first action, refuses after Stop and keeps the turn running", async () => {
    const { service, thread, turns, events } = await start();
    service.submit(thread.id, send({ agentEntry: { computer: "auto" } }) as never, browserInstance);
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const scope = scopeOf(turns[0]!);
    // Only the exact live turn, after one claim.
    expect(() => entryStep(service, { ...scope, turnId: "other" }, "claim")).toThrow();
    expect(entryStep(service, scope, "claim")).toMatchObject({ phase: "claim", computer: true });
    expect(service.thread(thread.id).thread.agentAccess).toBeUndefined();
    entryStep(service, scope, "activate", "computer");
    expect(service.thread(thread.id).thread.agentAccess).toEqual({ turnId: scope.turnId, revision: expect.any(Number), computer: { state: "starting", origin: "agent" } });
    entryStep(service, scope, "bind", "computer");
    expect(service.thread(thread.id).thread.agentAccess?.computer).toEqual({ state: "active", origin: "agent" });
    entryStep(service, scope, "use", "computer");
    expect(events.filter(event => event.type === "thread.changed").map(event => (event.agentAccess as { computer?: { state: string } } | undefined)?.computer?.state))
      .toEqual(expect.arrayContaining(["starting", "active"]));
    // A stale stop (another turn) changes nothing.
    expect(service.stopAgentAccess(thread.id, "other-turn", "computer")).toMatchObject({ stopped: false });
    const stopped = service.stopAgentAccess(thread.id, scope.turnId, "computer");
    expect(stopped.stopped).toBe(true);
    expect(stopped.thread.agentAccess).toEqual({ turnId: scope.turnId, revision: expect.any(Number) });
    expect(() => entryStep(service, scope, "use", "computer")).toThrow();
    expect(() => entryStep(service, scope, "activate", "computer")).toThrow();
    expect(service.thread(thread.id).thread.runState.status).toBe("running");
    finish(0);
    await vi.waitFor(() => expect(service.thread(thread.id).thread.runState.status).not.toBe("running"));
    expect(service.thread(thread.id).thread.agentAccess).toBeUndefined();
  });

  it("steers before access starts, queues after, and an explicit Off sent meanwhile refuses an unstarted capability", async () => {
    const { service, thread, turns, steers } = await start();
    service.submit(thread.id, send({ agentEntry: { computer: "auto", browser: "auto" } }) as never, browserInstance);
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const scope = scopeOf(turns[0]!);
    entryStep(service, scope, "claim");
    // A neutral follow-up steers and never re-arms or upgrades the running turn.
    expect(service.submit(thread.id, send({ text: "Also check the example folder", agentEntry: { computer: "auto" } }) as never, browserInstance))
      .toMatchObject({ outcome: "live-input" });
    await vi.waitFor(() => expect(steers).toHaveLength(1));
    // An explicit Off for the browser refuses its later start.
    expect(service.submit(thread.id, send({ text: "No browser please", agentEntry: { browser: "off" } }) as never, browserInstance))
      .toMatchObject({ outcome: "live-input" });
    expect(() => entryStep(service, scope, "activate", "browser")).toThrow();
    entryStep(service, scope, "activate", "computer");
    expect(service.submitLiveInput(thread.id, "A typed follow-up")).toMatchObject({ disposition: "queued" });
    const queued = service.submit(thread.id, send({ text: "Next task", agentEntry: { computer: "auto" } }) as never, browserInstance);
    expect(queued).toMatchObject({ outcome: "live-input", reason: "closed_before_dispatch" });
    expect(steers.length).toBeLessThanOrEqual(2);
    // Each queued message becomes its own turn in order; the queued neutral one keeps its eligibility in this process.
    for (let index = 0; !turns.some(body => (body.text as string).includes("Next task")); index += 1) {
      finish(index);
      await vi.waitFor(() => expect(turns.length).toBeGreaterThanOrEqual(index + 2));
    }
    const next = turns.find(body => (body.text as string).includes("Next task"))!;
    expect(next.agentEntry).toMatchObject({ computer: true });
    expect(next.agentEntry).not.toHaveProperty("browser");
  });

  it("queues a steer that races an activation with its own eligibility, and keeps steering closed after Stop", async () => {
    const { service, thread, turns, steers } = await start();
    service.submit(thread.id, send({ agentEntry: { computer: "auto" } }) as never, browserInstance);
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const scope = scopeOf(turns[0]!);
    entryStep(service, scope, "claim");
    // Offered as a steer, but access starts before it is dispatched: it queues instead.
    expect(service.submit(thread.id, send({ text: "Raced follow-up", agentEntry: { computer: "auto" } }) as never, browserInstance))
      .toMatchObject({ outcome: "live-input" });
    entryStep(service, scope, "activate", "computer");
    entryStep(service, scope, "bind", "computer");
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(steers).toEqual([]);
    expect(service.stopAgentAccess(thread.id, scope.turnId, "computer")).toMatchObject({ stopped: true });
    // After Stop the agent still refuses steering for this turn, so the console queues too.
    expect(service.submit(thread.id, send({ text: "After stop", agentEntry: { computer: "off" } }) as never, browserInstance))
      .toMatchObject({ outcome: "live-input", reason: "closed_before_dispatch" });
    expect(service.submitLiveInput(thread.id, "Typed after stop")).toMatchObject({ disposition: "queued" });
    expect(steers).toEqual([]);
    finish(0);
    await vi.waitFor(() => expect(turns.length).toBeGreaterThanOrEqual(2));
    const raced = turns.find(body => (body.text as string).includes("Raced follow-up"))!;
    expect(raced.agentEntry).toMatchObject({ computer: true });
    finish(1);
    await vi.waitFor(() => expect(turns.some(body => (body.text as string).includes("After stop"))).toBe(true));
    expect(turns.find(body => (body.text as string).includes("After stop"))).not.toHaveProperty("agentEntry");
  });

  it("runs a queued neutral message unarmed after the agent changed, and cancel clears access", async () => {
    const { service, thread, turns, setSupport } = await start();
    service.submit(thread.id, send({ agentEntry: { computer: "auto" } }) as never, browserInstance);
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const scope = scopeOf(turns[0]!);
    entryStep(service, scope, "claim");
    entryStep(service, scope, "activate", "computer");
    entryStep(service, scope, "bind", "computer");
    service.submit(thread.id, send({ text: "Queued later", agentEntry: { computer: "auto" } }) as never, browserInstance);
    setSupport(() => false);
    await service.refreshAgents();
    // Loss ends access for the turn; the turn itself continues.
    expect(service.thread(thread.id).thread.agentAccess?.computer).toBeUndefined();
    expect(service.thread(thread.id).thread.runState.status).toBe("running");
    finish(0);
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    expect(turns[1]).not.toHaveProperty("agentEntry");

    // Cancelling a response clears what the agent started in it.
    setSupport(() => true);
    await service.refreshAgents();
    finish(1);
    await vi.waitFor(() => expect(service.thread(thread.id).thread.runState.status).not.toBe("running"));
    service.submit(thread.id, send({ text: "Another task", agentEntry: { computer: "auto" } }) as never, browserInstance);
    await vi.waitFor(() => expect(turns).toHaveLength(3));
    const third = scopeOf(turns[2]!);
    entryStep(service, third, "claim");
    entryStep(service, third, "activate", "computer");
    expect(service.thread(thread.id).thread.agentAccess?.computer).toMatchObject({ state: "starting" });
    await service.cancelTurn(thread.id, "user-stop");
    expect(service.thread(thread.id).thread.agentAccess?.computer).toBeUndefined();
    expect(() => entryStep(service, third, "bind", "computer")).toThrow();
  });
});

describe("agent entry routes", () => {
  it("accepts only an exact composer request, offers the owner steps and stops through the exact-origin route", async () => {
    const root = await temporaryRoot();
    roots.push(root);
    const staticDir = join(root, "static");
    await mkdir(staticDir, { recursive: true });
    await writeFile(join(staticDir, "index.html"), "<!doctype html><title>web</title>");
    const turns: Record<string, unknown>[] = [];
    const handle = await startWebServer({ host: "127.0.0.1", port: 0, stateDir: join(root, "state"), staticDir, discoveryIntervalMs: 0, purgeIntervalMs: 0,
      discoverImpl: async () => [fakeDiscoveredAgent()],
      fetchImpl: operatorFetch({ browserInstance, computerUse: { configured: true }, agentEntry: true, onTurn: body => { turns.push(body); },
        turns: () => new ReadableStream<Uint8Array>({ start(controller) { held.push(controller); } }) }) });
    servers.push(handle);
    const base = `http://127.0.0.1:${String(handle.port)}`;
    const boot = await (await fetch(`${base}/api/v1/bootstrap`)).json() as { browserExtension: Record<string, unknown> };
    expect(boot.browserExtension).toMatchObject({ agentEntryVersion: 1 });
    const created = await fetch(`${base}/api/v1/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceId: "agent-one" }) });
    const id = ((await created.json()) as { thread: { id: string } }).thread.id;
    const post = (path: string, body: object, headers: Record<string, string> = { origin: base, "X-Mono-Browser-Instance": browserInstance }) =>
      fetch(`${base}/api/v1/threads/${id}/${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    for (const agentEntry of [{}, { browser: "shared" }, { computer: true }, { computer: "auto", desktop: "auto" }, "auto"]) {
      expect((await post("composer-submissions", send({ agentEntry }))).status).toBe(400);
    }
    for (const route of ["turns", "submissions", "live-input"]) {
      expect((await post(route, { text: "Example", submissionId: crypto.randomUUID(), agentEntry: { computer: "auto" } })).status).toBe(400);
    }
    expect(turns).toHaveLength(0);
    expect((await post("composer-submissions", send({ agentEntry: { computer: "auto" } }))).status).toBe(202);
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const scope = scopeOf(turns[0]!);
    const options = { stateDir: handle.stateDir };
    await confirmWebAgentEntry(scope, { phase: "claim" }, options);
    await expect(confirmWebAgentEntry(scope, { phase: "claim" }, options)).rejects.toMatchObject({ code: "browser_turn_refused" });
    await expect(confirmWebAgentEntry({ ...scope, version: 1, browser: "isolated" }, { phase: "activate", capability: "computer" }, options)).rejects.toMatchObject({ code: "browser_turn_refused" });
    await confirmWebAgentEntry(scope, { phase: "activate", capability: "computer" }, options);
    await confirmWebAgentEntry(scope, { phase: "bind", capability: "computer" }, options);
    const detail = await (await fetch(`${base}/api/v1/threads/${id}`)).json() as { thread: { agentAccess?: unknown } };
    expect(detail.thread.agentAccess).toMatchObject({ turnId: scope.turnId, computer: { state: "active", origin: "agent" } });
    // Stop needs the exact console origin and the exact turn.
    expect((await post("agent-access/stop", { turnId: scope.turnId, capability: "computer" }, {})).status).toBe(403);
    expect((await post("agent-access/stop", { turnId: scope.turnId, capability: "chrome" })).status).toBe(400);
    expect((await post("agent-access/stop", { capability: "browser" })).status).toBe(400);
    expect((await post("agent-access/stop", { capability: "browser", off: true }, {})).status).toBe(403);
    expect((await post("agent-access/stop", { capability: "browser", off: true })).status).toBe(200);
    for (const invalid of [{ capability: "computer", off: true }, { capability: "browser", off: false },
      { turnId: scope.turnId, capability: "browser", off: true }, { capability: "browser", includeQueued: true }]) {
      expect((await post("agent-access/stop", invalid)).status).toBe(400);
    }
    const stopped = await (await post("agent-access/stop", { turnId: scope.turnId, capability: "computer" })).json() as { stopped: boolean; thread: { agentAccess?: { computer?: unknown } } };
    expect(stopped.stopped).toBe(true);
    expect(stopped.thread.agentAccess?.computer).toBeUndefined();
    await expect(confirmWebAgentEntry(scope, { phase: "use", capability: "computer" }, options)).rejects.toMatchObject({ code: "browser_turn_refused" });
    finish(0);
  });
});
