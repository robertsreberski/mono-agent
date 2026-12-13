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
