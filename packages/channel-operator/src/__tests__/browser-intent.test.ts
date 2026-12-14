import { describe, expect, it, vi } from "vitest";
import type { AgentRequestBase } from "@mono-agent/contracts";
import { startTuiAdapter, type BrowserTurnOperator } from "../index.js";

const sourceId = "example";
const intent = (instance: string) => ({ version: 1, sourceId, instance, mode: "shared", dispatchId: "D".repeat(43) });
const web = { threadId: "thread-one", turnId: "turn-one", userMessageId: "message-one", ownerText: "Hello", sharedBrowser: { schema: 2, mode: "shared" } };
const turn = { client: "web", conversationId: "web:thread-one", text: "Hello", metadata: { web } };
const post = (url: string, body: unknown, headers: Record<string, string> = {}) => fetch(url, {
  method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
});

describe("positive browser operator dispatch", () => {
  it("rejects unsupported, changed, inconsistent or non-owner turns before dispatch and never accepts positives on the plain path", async () => {
    const respond = vi.fn(async () => ({ text: "example" }));
    const old = await startTuiAdapter({ port: 0, responder: { respond } });
    try {
      expect((await (await fetch(old.infoUrl)).json() as { capabilities: object }).capabilities).not.toHaveProperty("browserIntent");
      expect((await post(`${old.baseUrl}/v1/browser/turns`, { ...turn, browserIntent: intent("old") })).status).toBe(400);
    } finally { await old.stop(); }
    const operator: BrowserTurnOperator = { sourceId, run: async (_scope, _metadata, run) => run() };
    const adapter = await startTuiAdapter({ port: 0, responder: { respond }, browserIntent: operator });
    try {
      const info = await (await fetch(adapter.infoUrl)).json() as { capabilities: { browserIntent: { instance: string } } };
      expect(info.capabilities).not.toHaveProperty("browserReadiness");
      expect(info.capabilities.browserIntent).toMatchObject({ version: 1, sourceId });
      const { instance } = info.capabilities.browserIntent;
      const headers = { "X-Mono-Browser-Instance": instance };
      const url = `${adapter.baseUrl}/v1/browser/turns`;
      const body = { ...turn, browserIntent: intent(instance) };
      expect((await post(adapter.turnsUrl, body)).status).toBe(400);
      expect((await post(adapter.turnsUrl, turn)).status).toBe(400);
      expect((await post(url, body)).status).toBe(400);
      expect((await post(url, body, { ...headers, Origin: adapter.baseUrl })).status).toBe(400);
      expect((await post(`${url}?x=1`, body, headers)).status).toBe(400);
      for (const patch of [
        { client: "tui" }, { conversationId: "web:other" }, { processJobWakeDeliveryKey: "wake" }, { toolEnvironment: {} },
        { metadata: { web, cron: {} } }, { metadata: { web, webhook: {} } },
        ...[{ trigger: {} }, { ownerText: undefined }, { userMessageId: "" }, { sharedBrowser: { schema: 1 } }, { sharedBrowser: { schema: 2, mode: "isolated" } }]
          .map(change => ({ metadata: { web: { ...web, ...change } } })),
        ...[{ version: 2 }, { sourceId: "other" }, { instance: "old" }, { mode: "off" }, { dispatchId: undefined }]
          .map(change => ({ browserIntent: { ...body.browserIntent, ...change } })),
      ]) expect((await post(url, { ...body, ...patch }, headers)).status).toBe(400);
      expect(respond).not.toHaveBeenCalled();
      expect(await (await post(adapter.turnsUrl, { ...turn, metadata: { web: { ...web, sharedBrowser: { schema: 1 } } } })).text()).toContain('"kind":"finish"');
      expect(respond).toHaveBeenCalledOnce();
    } finally { await adapter.stop(); }
  });

  it("blocks targeted, run-only, untargeted and wake steering until the positive request settles", async () => {
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const offerLiveInput = vi.fn(() => ({ status: "unavailable" as const, reason: "inactive" as const }));
    const respond = vi.fn(async (request: AgentRequestBase) => {
      request.onLiveInputOwnership?.({ status: "ready", runId: "run" });
      await hold;
      return { text: "done" };
    });
    const operator: BrowserTurnOperator = { sourceId, async run(scope, metadata, run) {
      expect(scope).toMatchObject({ threadId: web.threadId, turnId: web.turnId, sourceId, mode: "shared", userMessageId: web.userMessageId });
      expect(JSON.stringify(metadata)).not.toContain(scope.dispatchId);
      return run();
    } };
    const adapter = await startTuiAdapter({ port: 0, browserIntent: operator, responder: { liveInputOwnership: { version: 1 }, respond, offerLiveInput } });
    try {
      const info = await (await fetch(adapter.infoUrl)).json() as { capabilities: { browserIntent: { instance: string } } };
      const { instance } = info.capabilities.browserIntent;
      const response = await post(`${adapter.baseUrl}/v1/browser/turns`, { ...turn, browserIntent: intent(instance) }, { "X-Mono-Browser-Instance": instance });
      expect(response.status).toBe(200);
      expect(respond).toHaveBeenCalledOnce();
      const send = (patch: object) => post(`${adapter.baseUrl}/v1/conversations/${encodeURIComponent(turn.conversationId)}/live-input`, {
        id: "live-one", receivedAt: new Date().toISOString(), text: "Hello", ...patch,
      });
      for (const patch of [{}, { targetRunId: "run" }, { targetTurnId: web.turnId }, { deliveryKey: "process-job:job" }]) {
        expect(await (await send(patch)).json()).toMatchObject({ status: "unavailable" });
      }
      expect(offerLiveInput).not.toHaveBeenCalled();
      release();
      expect(await response.text()).toContain('"kind":"finish"');
      await send({});
      expect(offerLiveInput).toHaveBeenCalledOnce();
    } finally { release(); await adapter.stop(); }
  });

  it("accepts v2 Use Computer dispatches only from agents that advertise them, keeps v1 Chrome-only unchanged, and refuses hints on the plain path", async () => {
    const respond = vi.fn(async () => ({ text: "example" }));
    const scopes: unknown[] = [];
    const run: BrowserTurnOperator["run"] = async (scope, _metadata, next) => { scopes.push(scope); return next(); };
    const plain = await startTuiAdapter({ port: 0, responder: { respond }, browserIntent: { sourceId, run } });
    try {
      const info = await (await fetch(plain.infoUrl)).json() as { capabilities: { browserIntent: { instance: string } } };
      expect(info.capabilities).not.toHaveProperty("computerUse");
      const { instance } = info.capabilities.browserIntent;
      const computerWeb = { ...web, sharedBrowser: undefined, computerUse: { schema: 1 } };
      const v2 = { version: 2, sourceId, instance, computer: true, dispatchId: "C".repeat(43) };
      // An older agent (no v2 support) refuses a Use Computer dispatch.
      expect((await post(`${plain.baseUrl}/v1/browser/turns`, { ...turn, metadata: { web: computerWeb }, browserIntent: v2 }, { "X-Mono-Browser-Instance": instance })).status).toBe(400);
    } finally { await plain.stop(); }

    const webRuns: object[] = [];
    const operator: BrowserTurnOperator = { sourceId, computerUse: { configured: true }, run,
      runWeb: async (metadata, next) => { webRuns.push(metadata); return next(); } };
    const adapter = await startTuiAdapter({ port: 0, responder: { respond }, browserIntent: operator });
    try {
      const info = await (await fetch(adapter.infoUrl)).json() as { capabilities: { browserIntent: { instance: string }; computerUse: unknown } };
      expect(info.capabilities.computerUse).toEqual({ version: 1, configured: true });
      const { instance } = info.capabilities.browserIntent;
      const headers = { "X-Mono-Browser-Instance": instance };
      const url = `${adapter.baseUrl}/v1/browser/turns`;
      const { sharedBrowser: _browser, ...plainWeb } = web;
      const computerOnly = { ...turn, metadata: { web: { ...plainWeb, computerUse: { schema: 1 } } },
        browserIntent: { version: 2, sourceId, instance, computer: true, dispatchId: "C".repeat(43) } };
      const combined = { ...turn, metadata: { web: { ...web, computerUse: { schema: 1 } } },
        browserIntent: { version: 2, sourceId, instance, mode: "shared", computer: true, dispatchId: "B".repeat(43) } };
      for (const patch of [
        { browserIntent: { ...computerOnly.browserIntent, computer: false } },
        { browserIntent: { ...computerOnly.browserIntent, version: 1 } },
        { browserIntent: { ...computerOnly.browserIntent, mode: "off" } },
        { browserIntent: { ...computerOnly.browserIntent, extra: true } },
        { metadata: { web: plainWeb } },
        { metadata: { web: { ...plainWeb, computerUse: { schema: 1, granted: true } } } },
        { metadata: { web: { ...plainWeb, computerUse: { schema: 1 }, sharedBrowser: { schema: 2, mode: "shared" } } } },
      ]) expect((await post(url, { ...computerOnly, ...patch }, headers)).status).toBe(400);
      // A v1 Chrome-only dispatch may not carry the Use Computer hint.
      expect((await post(url, { ...turn, metadata: { web: { ...web, computerUse: { schema: 1 } } }, browserIntent: intent(instance) }, headers)).status).toBe(400);
      // The ordinary route refuses every positive hint, including Use Computer.
      expect((await post(adapter.turnsUrl, { ...turn, metadata: { web: { ...plainWeb, computerUse: { schema: 1 } } } })).status).toBe(400);
      expect(respond).not.toHaveBeenCalled();
      expect(await (await post(url, computerOnly, headers)).text()).toContain('"kind":"finish"');
      expect(await (await post(url, combined, headers)).text()).toContain('"kind":"finish"');
      expect(await (await post(url, { ...turn, browserIntent: intent(instance) }, headers)).text()).toContain('"kind":"finish"');
      expect(scopes).toEqual([
        expect.objectContaining({ version: 2, computer: true, threadId: web.threadId, userMessageId: web.userMessageId }),
        expect.objectContaining({ version: 2, computer: true, mode: "shared" }),
        expect.objectContaining({ version: 1, mode: "shared" }),
      ]);
      expect(scopes[0]).not.toHaveProperty("mode");
      expect(scopes[2]).not.toHaveProperty("computer");
      // Ordinary web-client turns are marked at ingress; tui clients are not.
      expect(webRuns).toHaveLength(0);
      expect(await (await post(adapter.turnsUrl, { ...turn, metadata: { web: plainWeb } })).text()).toContain('"kind":"finish"');
      expect(await (await post(adapter.turnsUrl, { client: "tui", conversationId: "tui:one", text: "Hello" })).text()).toContain('"kind":"finish"');
      expect(webRuns).toHaveLength(1);
      expect(webRuns[0]).toMatchObject({ source: "web" });
    } finally { await adapter.stop(); }
  });
});

describe("agent-started access on the positive path", () => {
  const { sharedBrowser: _browser, ...plainWeb } = web;
  const envelope = (instance: string, bits: Record<string, unknown> = { computer: true }) => ({ version: 1, sourceId, instance, entryId: "E".repeat(43), ...bits });
  const hint = (bits: Record<string, unknown> = { computer: true }) => ({ schema: 1, ...bits });
  const entered: string[] = [];

  async function start(extra: Partial<BrowserTurnOperator> = {}, responder: Record<string, unknown> = {}) {
    const respond = vi.fn(async (request: AgentRequestBase) => {
      (responder.onRespond as ((request: AgentRequestBase) => Promise<void>) | undefined)?.(request);
      if (responder.hold) await responder.hold;
      return { text: "done" };
    });
    const calls: Array<{ kind: string; scope?: unknown; metadata: object }> = [];
    const operator: BrowserTurnOperator = {
      sourceId, computerUse: { configured: true }, agentEntry: { version: 1 },
      run: async (scope, metadata, next) => { calls.push({ kind: "run", scope, metadata }); return next(); },
      runWeb: async (metadata, next) => { calls.push({ kind: "web", metadata }); return next(); },
      arm: async (scope, metadata, next, onEntered) => {
        calls.push({ kind: "arm", scope, metadata });
        (responder.onArm as ((enter: () => void) => void) | undefined)?.(onEntered);
        entered.push(scope.entryId);
        return next();
      },
      ...extra,
    };
    const adapter = await startTuiAdapter({ port: 0, browserIntent: operator,
      responder: { respond, ...(responder.offerLiveInput ? { offerLiveInput: responder.offerLiveInput, liveInputOwnership: { version: 1 } } : {}) } as never });
    const info = await (await fetch(adapter.infoUrl)).json() as { capabilities: Record<string, any> };
    const instance = info.capabilities.browserIntent.instance as string;
    return { adapter, info, instance, respond, calls, url: `${adapter.baseUrl}/v1/browser/turns`, headers: { "X-Mono-Browser-Instance": instance } };
  }

  it("rejects duplicate and escaped duplicate keys before admitting positive dispatches", async () => {
    const { adapter, instance, calls, url, headers } = await start({ chromeEntry: { version: 1 } });
    try {
      const entry = JSON.stringify({ ...turn, metadata: { web: { ...plainWeb, agentEntry: { schema: 2, browser: "choice" } } },
        agentEntry: envelope(instance, { version: 2, browser: "choice" }) });
      const manual = JSON.stringify({ ...turn, browserIntent: intent(instance) });
      for (const body of [
        entry.replace('"browser":"choice"', '"browser":"off","browser":"choice"'),
        entry.replace('"version":2', '"\\u0076ersion":1,"version":2'),
        entry.replace('{', '{"agentEntry":{},'),
        manual.replace('"mode":"shared"', '"mode":"isolated","mode":"shared"'),
      ]) {
        const result = await fetch(url, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body });
        expect(result.status).toBe(400);
        expect(await result.json()).toEqual({ error: "invalid_browser_dispatch" });
      }
      expect(calls).toHaveLength(0);
    } finally { await adapter.stop(); }
  });

  it("requires independent support and an exact version-two choice hint for lazy Chrome", async () => {
    for (const offered of [false, true]) {
      const { adapter, info, instance, calls, url, headers } = await start(offered ? { chromeEntry: { version: 1 } } : {});
      try {
        expect(info.capabilities.chromeEntry).toEqual(offered ? { version: 1 } : undefined);
        const body = { ...turn, metadata: { web: { ...plainWeb, agentEntry: { schema: 2, browser: "choice" } } },
          agentEntry: envelope(instance, { version: 2, browser: "choice" }) };
        for (const patch of [
          { metadata: { web: { ...plainWeb, agentEntry: hint({ browser: "choice" }) } } },
          { agentEntry: { ...body.agentEntry, browser: "shared" } },
          { agentEntry: { ...body.agentEntry, version: 1 } },
          { agentEntry: { ...body.agentEntry, mode: "shared" } },
          { agentEntry: { ...body.agentEntry, instance: "stale" } },
          { browserIntent: intent(instance), metadata: { web: { ...web, agentEntry: body.metadata.web.agentEntry } } },
        ]) expect((await post(url, { ...body, ...patch }, headers)).status).toBe(400);
        expect(calls).toHaveLength(0);
        const result = await post(url, body, headers);
        expect(result.status).toBe(offered ? 200 : 400);
        if (offered) {
          expect(await result.text()).toContain('"kind":"finish"');
          expect(calls[1]).toMatchObject({ kind: "arm", scope: { version: 2, browser: "choice" } });
        }
      } finally { await adapter.stop(); }
    }
  });

  it("is advertised only by operators that arm, and refuses every malformed, tampered or overlapping envelope before dispatch", async () => {
    const without = await start({ agentEntry: undefined } as never);
    try {
      expect(without.info.capabilities).not.toHaveProperty("agentEntry");
      const body = { ...turn, metadata: { web: { ...plainWeb, agentEntry: hint() } }, agentEntry: envelope(without.instance) };
      expect((await post(without.url, body, without.headers)).status).toBe(400);
    } finally { await without.adapter.stop(); }

    const { adapter, info, instance, respond, calls, url, headers } = await start();
    try {
      expect(info.capabilities.agentEntry).toEqual({ version: 1 });
      const body = { ...turn, metadata: { web: { ...plainWeb, agentEntry: hint() } }, agentEntry: envelope(instance) };
      const manualShared = { version: 1, sourceId, instance, mode: "shared", dispatchId: "D".repeat(43) };
      for (const patch of [
        { agentEntry: envelope(instance, { computer: false }) },
        { agentEntry: envelope(instance, { browser: "shared" }), metadata: { web: { ...plainWeb, agentEntry: hint({ browser: "shared" }) } } },
        { agentEntry: envelope(instance, {}) , metadata: { web: { ...plainWeb, agentEntry: { schema: 1 } } } },
        { agentEntry: { ...envelope(instance), version: 2 } },
        { agentEntry: { ...envelope(instance), instance: "old" } },
        { agentEntry: { ...envelope(instance), sourceId: "other" } },
        { agentEntry: { ...envelope(instance), entryId: "short" } },
        { agentEntry: { ...envelope(instance), extra: true } },
        // The public hint must name exactly the envelope's bits.
        { metadata: { web: plainWeb } },
        { metadata: { web: { ...plainWeb, agentEntry: hint({ browser: "isolated" }) } } },
        { metadata: { web: { ...plainWeb, agentEntry: hint({ computer: true, browser: "isolated" }) } } },
        { metadata: { web: { ...plainWeb, trigger: {}, agentEntry: hint() } } },
        { metadata: { web: { ...plainWeb, agentEntry: hint(), computerUse: { schema: 1 } } } },
        // A manual half that does not parse refuses the whole envelope.
        { browserIntent: { ...manualShared, mode: "off" } },
        // A capability is never both selected and armed.
        { browserIntent: { version: 2, sourceId, instance, computer: true, dispatchId: "C".repeat(43) },
          metadata: { web: { ...plainWeb, computerUse: { schema: 1 }, agentEntry: hint() } } },
        { browserIntent: manualShared, agentEntry: envelope(instance, { browser: "isolated" }),
          metadata: { web: { ...web, agentEntry: hint({ browser: "isolated" }) } } },
        { browserIntent: { ...manualShared, dispatchId: "E".repeat(43) }, metadata: { web: { ...web, agentEntry: hint() } } },
      ]) expect((await post(url, { ...body, ...patch }, headers)).status, JSON.stringify(patch)).toBe(400);
      // The hint alone is refused on both paths.
      expect((await post(url, { ...turn, metadata: { web: { ...web, agentEntry: hint() } }, browserIntent: manualShared }, headers)).status).toBe(400);
      expect((await post(adapter.turnsUrl, { ...turn, metadata: { web: { ...plainWeb, agentEntry: hint() } } })).status).toBe(400);
      expect((await post(adapter.turnsUrl, body)).status).toBe(400);
      expect(respond).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
    } finally { await adapter.stop(); }
  });

  it("arms an entry-only request under the web marker and a mixed one inside the manual guard, without the entry ID in metadata", async () => {
    const { adapter, instance, respond, calls, url, headers } = await start();
    try {
      const only = { ...turn, metadata: { web: { ...plainWeb, agentEntry: hint({ browser: "isolated", computer: true }) } }, agentEntry: envelope(instance, { browser: "isolated", computer: true }) };
      expect(await (await post(url, only, headers)).text()).toContain('"kind":"finish"');
      expect(calls.map((call) => call.kind)).toEqual(["web", "arm"]);
      expect(calls[1]!.scope).toEqual({ version: 1, browser: "isolated", computer: true, sourceId, instance, entryId: "E".repeat(43),
        threadId: web.threadId, turnId: web.turnId, userMessageId: web.userMessageId });
      expect(calls[1]!.metadata).toBe(calls[0]!.metadata);
      expect(JSON.stringify(calls[1]!.metadata)).not.toContain("E".repeat(43));

      calls.length = 0;
      const mixed = { ...turn, metadata: { web: { ...web, agentEntry: hint() } }, agentEntry: envelope(instance),
        browserIntent: { version: 1, sourceId, instance, mode: "shared", dispatchId: "D".repeat(43) } };
      expect(await (await post(url, mixed, headers)).text()).toContain('"kind":"finish"');
      expect(calls.map((call) => call.kind)).toEqual(["run", "arm"]);
      expect(calls[1]!.metadata).toBe(calls[0]!.metadata);
      expect(respond).toHaveBeenCalledTimes(2);
    } finally { await adapter.stop(); }
  });

  it("keeps steering open until access starts, then queues it until the request settles", async () => {
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    let enter!: () => void;
    const offerLiveInput = vi.fn(() => ({ status: "unavailable" as const, reason: "inactive" as const }));
    const { adapter, instance, url, headers } = await start({}, {
      hold, offerLiveInput,
      onRespond: (request: AgentRequestBase) => { request.onLiveInputOwnership?.({ status: "ready", runId: "run" }); },
      onArm: (onEntered: () => void) => { enter = onEntered; },
    });
    try {
      const response = await post(url, { ...turn, metadata: { web: { ...plainWeb, agentEntry: hint() } }, agentEntry: envelope(instance) }, headers);
      expect(response.status).toBe(200);
      const send = () => post(`${adapter.baseUrl}/v1/conversations/${encodeURIComponent(turn.conversationId)}/live-input`, {
        id: `live-${String(Math.random()).slice(2)}`, receivedAt: new Date().toISOString(), text: "Hello",
      });
      await vi.waitFor(() => expect(enter).toBeDefined());
      await send();
      expect(offerLiveInput).toHaveBeenCalledTimes(1);
      enter();
      expect(await (await send()).json()).toMatchObject({ status: "unavailable" });
      expect(offerLiveInput).toHaveBeenCalledTimes(1);
      release();
      expect(await response.text()).toContain('"kind":"finish"');
      await send();
      expect(offerLiveInput).toHaveBeenCalledTimes(2);
    } finally { release(); await adapter.stop(); }
  });
});
