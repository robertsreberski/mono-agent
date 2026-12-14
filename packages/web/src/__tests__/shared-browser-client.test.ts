import { browserInstance, browserScope, grantBrowser } from "./browser-dispatch.js";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { AgentRequestBase } from "@mono-agent/contracts";
import { startTuiAdapter, type AgentEntryScope } from "@mono-agent/channel-operator";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

import { CHROME_EXTENSION_ID } from "../browser-extension.js";
import type { ExtensionFrame, RelayFrame } from "../browser-relay/protocol.js";
import type { WebBrowserStatus } from "../contracts.js";
import { confirmWebAgentEntry, confirmWebBrowserTurn, createWebSharedBrowserClient, deliverWebNotification } from "../notification-client.js";
import { startWebServer, type WebServerHandle } from "../server.js";
import { FakeExtension } from "./browser-relay-fixtures.js";
import { fakeDiscoveredAgent, fakeProcessJob, operatorFetch, temporaryRoot } from "./helpers.js";

const cleanup: string[] = [];
const servers: WebServerHandle[] = [];
const sockets: WebSocket[] = [];
const heldTurns: ReadableStreamDefaultController<Uint8Array>[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  for (const stream of heldTurns.splice(0)) {
    try { stream.close(); } catch { /* already finished */ }
  }
  await Promise.all(servers.splice(0).map(async (server) => server.stop()));
  await Promise.all(cleanup.splice(0).map(async (path) => rm(path, { recursive: true, force: true })));
});

async function start(operator?: string): Promise<{ handle: WebServerHandle; baseUrl: string; turnBodies: Record<string, unknown>[]; steers: unknown[] }> {
  const root = await temporaryRoot();
  cleanup.push(root);
  const staticDir = join(root, "static");
  await mkdir(staticDir, { recursive: true });
  await writeFile(join(staticDir, "index.html"), "<!doctype html><title>web</title>");
  const turnBodies: Record<string, unknown>[] = [];
  const steers: unknown[] = [];
  const handle = await startWebServer({
    host: "127.0.0.1", port: 0, stateDir: join(root, "state"), staticDir, discoveryIntervalMs: 0, purgeIntervalMs: 0,
    discoverImpl: async () => [operator ? fakeDiscoveredAgent({ baseUrl: operator,
      source: { ...fakeDiscoveredAgent().source, pid: process.pid, startedAt: new Date(performance.timeOrigin).toISOString() },
    }) : fakeDiscoveredAgent()],
    fetchImpl: operator ? fetch : operatorFetch({ browserInstance, agentEntry: true, chromeEntry: true, supportsLiveInput: true, supportsLiveInputTargeting: true,
      onLiveInput: (_conversation, body) => { steers.push(body); return { status: "applied", runId: "ordinary" }; },
      onTurn: (body) => { turnBodies.push(body); },
      turns: () => new ReadableStream<Uint8Array>({ start(controller) { heldTurns.push(controller); } }),
    }),
  });
  servers.push(handle);
  return { handle, baseUrl: `http://127.0.0.1:${String(handle.port)}`, turnBodies, steers };
}

async function createThread(baseUrl: string): Promise<string> {
  const created = await fetch(`${baseUrl}/api/v1/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceId: "agent-one" }) });
  return ((await created.json()) as { thread: { id: string } }).thread.id;
}

async function typedTurn(baseUrl: string, threadId?: string, shared = false): Promise<{ threadId: string; turnId: string }> {
  const id = threadId ?? await createThread(baseUrl);
  const submitted = await fetch(`${baseUrl}/api/v1/threads/${id}/${shared ? "composer-submissions" : "submissions"}`, {
    method: "POST", headers: { "content-type": "application/json", origin: baseUrl, ...(shared ? { "X-Mono-Browser-Instance": browserInstance } : {}) },
    body: JSON.stringify({ ...(shared ? { browserMode: "shared" } : {}), submissionId: crypto.randomUUID(), text: "Check the example site in my browser" }),
  });
  expect(submitted.status).toBe(202);
  return { threadId: id, turnId: ((await submitted.json()) as { turn: { id: string } }).turn.id };
}

async function connectExtension(baseUrl: string): Promise<{ socket: WebSocket; fake: FakeExtension; frames: RelayFrame[] }> {
  const socket = new WebSocket(`${baseUrl.replace("http", "ws")}/api/v1/browser/extension`, { origin: `chrome-extension://${CHROME_EXTENSION_ID}` });
  sockets.push(socket);
  const frames: RelayFrame[] = [];
  const fake = new FakeExtension((frame: ExtensionFrame) => socket.send(JSON.stringify(frame)));
  socket.on("message", (data) => {
    const frame = JSON.parse(String(data)) as RelayFrame;
    frames.push(frame);
    fake.receive(frame);
  });
  await new Promise<void>((resolve, reject) => { socket.once("open", () => resolve()); socket.once("error", reject); });
  fake.hello();
  await waitFor(() => frames.some((frame) => frame.type === "welcome"));
  return { socket, fake, frames };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting.");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const webMetadata = (body: Record<string, unknown> | undefined): Record<string, unknown> =>
  ((body?.metadata as Record<string, unknown> | undefined)?.web ?? {}) as Record<string, unknown>;

describe("shared Chrome for owner web turns", () => {
  it("never offers shared Chrome to ordinary messages or process-job wakes, even after connection", async () => {
    const { handle, baseUrl, turnBodies } = await start();
    await typedTurn(baseUrl);
    await waitFor(() => turnBodies.length === 1);
    expect(webMetadata(turnBodies[0])).toMatchObject({ consoleProjects: { schema: 1 } });
    expect(webMetadata(turnBodies[0])).not.toHaveProperty("sharedBrowser");

    const { socket } = await connectExtension(baseUrl);
    const typed = await typedTurn(baseUrl);
    await waitFor(() => turnBodies.length === 2);
    expect(webMetadata(turnBodies[1])).toMatchObject({ threadId: typed.threadId, turnId: typed.turnId });
    expect(webMetadata(turnBodies[1])).not.toHaveProperty("sharedBrowser");

    // A process-job wake is an ordinary live turn with console tools, but the owner did not type it.
    const threadId = await createThread(baseUrl);
    const processJob = fakeProcessJob({ conversationId: `web:${threadId}`, state: "succeeded" });
    await expect(deliverWebNotification({
      sourceId: "agent-one", triggerKind: "job", deliveryKey: processJob.wake.deliveryKey, threadId, processJob,
      wakePrompt: "Inspect the completed worker result",
    }, { stateDir: handle.stateDir, timeoutMs: 2_000 })).resolves.toMatchObject({ delivery: { delivered: true } });
    await waitFor(() => turnBodies.length === 3);
    expect(webMetadata(turnBodies[2])).toMatchObject({ threadId, consoleProjects: { schema: 1 } });
    expect(webMetadata(turnBodies[2])).not.toHaveProperty("sharedBrowser");
    const wakeTurnId = webMetadata(turnBodies[2]).turnId as string;
    await expect(createWebSharedBrowserClient({ sourceId: "agent-one", threadId, turnId: wakeTurnId }, { stateDir: handle.stateDir }))
      .rejects.toMatchObject({ code: "console_tool_revoked" });

    // Chrome leaves: no implicit upgrade to either browser mode.
    socket.close();
    await waitFor(async () => !((await (await fetch(`${baseUrl}/api/v1/browser/status`)).json()) as WebBrowserStatus).connected);
    const later = await typedTurn(baseUrl);
    await waitFor(() => turnBodies.length === 4);
    expect(webMetadata(turnBodies[3])).not.toHaveProperty("sharedBrowser");
    await expect(createWebSharedBrowserClient({ sourceId: "agent-one", ...later }, { stateDir: handle.stateDir }))
      .rejects.toMatchObject({ code: "console_tool_revoked" });
  });

  it("rejects raw duplicate keys in both exact Stop and thread Off before revoking access", async () => {
    const { baseUrl, turnBodies } = await start();
    await connectExtension(baseUrl);
    const threadId = await createThread(baseUrl);
    const choice = { ...input("off"), agentEntry: { browser: "auto-with-chrome" } };
    const receipt = await post(baseUrl, threadId, choice);
    const { turnId } = await receipt.json() as { turnId: string };
    await waitFor(() => turnBodies.length === 1);
    for (const body of [
      `{"capability":"browser","turnId":"old","turnId":"${turnId}"}`,
      '{"capability":"computer","capability":"browser","off":true}',
      '{"capability":"browser","off":false,"\\u006fff":true}',
    ]) {
      const response = await fetch(`${baseUrl}/api/v1/threads/${threadId}/agent-access/stop`, {
        method: "POST", headers: { origin: baseUrl, "content-type": "application/json" }, body,
      });
      expect(response.status).toBe(400);
    }
    const valid = await post(baseUrl, threadId, { capability: "browser", off: true }, { route: "agent-access/stop" });
    expect(await valid.json()).toMatchObject({ stopped: true });
    finish(0);
  });

  it.each(["stop", "thread Off", "off", "replace", "pre-bind", "starting", "settle"])("confirms only the typed Chrome entry and revokes it on %s", async ending => {
    const { handle, baseUrl, turnBodies } = await start();
    const { frames } = await connectExtension(baseUrl);
    const threadId = await createThread(baseUrl);
    const choice = { ...input("off"), agentEntry: { browser: "auto-with-chrome", computer: "off" } };
    expect((await post(baseUrl, threadId, choice)).status).toBe(202);
    expect((await post(baseUrl, threadId, { ...choice, agentEntry: { browser: "auto" } })).status).toBe(409);
    await waitFor(() => turnBodies.length === 1);
    const body = turnBodies[0]!;
    expect(webMetadata(body).agentEntry).toEqual({ schema: 2, browser: "choice" });
    const { turnId, userMessageId } = webMetadata(body) as { turnId: string; userMessageId: string };
    const entry = { ...body.agentEntry as Extract<AgentEntryScope, { version: 2 }>, threadId, turnId, userMessageId };
    const options = { stateDir: handle.stateDir };
    const step = (phase: "activate" | "bind" | "use") => confirmWebAgentEntry(entry, { phase, capability: "browser", mode: "shared" }, options);
    const mint = (client: "tool" | "commands" = "tool") => createWebSharedBrowserClient({ sourceId: entry.sourceId, threadId, turnId, client, entry }, options);
    const refused = { code: "browser_turn_refused" };
    await confirmWebAgentEntry(entry, { phase: "claim" }, options);
    await expect(mint()).rejects.toMatchObject(refused);
    expect(frames.some(frame => frame.type === "session.open")).toBe(false);
    await step("activate");
    expect(await detail(baseUrl, threadId)).toContain('"chrome":{"state":"starting"');
    await expect(mint("commands")).rejects.toMatchObject(refused);
    const connection = await mint();
    if (connection.status !== "connected") throw new Error("Missing typed grant");
    await expect(mint()).rejects.toMatchObject(refused);
    const off = () => post(baseUrl, threadId, { ...input("off"), agentEntry: { browser: "off" } });
    const drain = async () => {
      finish(0);
      if (ending === "starting" || ending === "off") {
        await waitFor(() => turnBodies.length === 2);
        expect(turnBodies[1]).not.toHaveProperty("agentEntry");
        finish(1);
      }
    };
    if (ending === "pre-bind" || ending === "starting") {
      if (ending === "starting") expect((await off()).status).toBe(202);
      await expect(connection.describe()).rejects.toMatchObject({ code: "shared_browser_revoked" });
      await expect(step("bind")).rejects.toMatchObject(refused);
      await drain();
      return;
    }
    await step("bind");
    await step("use");
    const active = await detail(baseUrl, threadId);
    expect(active).toContain('"chrome":{"state":"active"');
    expect(active).not.toContain(entry.entryId);
    expect(active).not.toContain(connection.endpoint);
    const waiting = connection.handoff({ reason: "Please finish signing in." });
    await waitFor(() => frames.some(frame => frame.type === "handoff"));
    if (ending === "replace") await connectExtension(baseUrl);
    else if (ending === "off") expect((await off()).status).toBe(202);
    else if (ending === "settle") finish(0);
    else {
      const request = ending === "thread Off" ? { capability: "browser", off: true } : { turnId, capability: "browser" };
      const stop = await post(baseUrl, threadId, request, { route: "agent-access/stop" });
      expect(await stop.json()).toMatchObject({ stopped: true, thread: { agentAccess: { browserEnd: { reason: "stopped" } } } });
    }
    await expect(waiting).resolves.toBe("ended");
    await expect(connection.describe()).rejects.toMatchObject({ code: "shared_browser_revoked" });
    await expect(step("use")).rejects.toMatchObject(refused);
    await expect(step("activate")).rejects.toMatchObject(refused);
    await expect(mint()).rejects.toMatchObject(refused);
    if (ending !== "settle") await drain();
  });

  it("grants a CDP endpoint, reports the group, waits for a handoff answered in the console or the page, and revokes", async () => {
    const { handle, baseUrl, turnBodies } = await start();
    const { socket, frames } = await connectExtension(baseUrl);
    const turn = await typedTurn(baseUrl, undefined, true);
    await waitFor(() => turnBodies.length === 1);
    const scope = browserScope(turnBodies[0]!);
    const { commands: connection, tool } = await grantBrowser(scope, handle.stateDir);
    expect(connection.endpoint).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/internal\/v1\/browser\/[A-Za-z0-9_-]{43}\/cdp$/u);
    expect(connection.group.title).toMatch(/^mono · .{1,24}$/u);
    await expect(connection.describe()).resolves.toEqual({
      connected: true, platform: null, group: connection.group, tabs: [], driver: "idle", handoff: null,
    });
    // The typed Browser tool gets its own capability for the same turn; the commands' grant is unchanged.
    expect(tool.endpoint).not.toBe(connection.endpoint);
    await expect(createWebSharedBrowserClient({ ...scope, admission: scope }, { stateDir: handle.stateDir }))
      .rejects.toMatchObject({ code: "browser_turn_refused" });
    await tool.revoke();
    await expect(connection.describe()).resolves.toMatchObject({ connected: true });

    const waiting = connection.handoff({ reason: "Sign in to the example site, then press Done." });
    await waitFor(() => frames.some((frame) => frame.type === "handoff"));
    const status = await (await fetch(`${baseUrl}/api/v1/browser/status`)).json() as WebBrowserStatus;
    expect(status.handoffs).toEqual([{ handoffId: expect.any(String), threadId: turn.threadId, reason: "Sign in to the example site, then press Done.", expiresAt: expect.any(String) }]);
    const handoffId = status.handoffs[0]!.handoffId;
    const answer = (headers: Record<string, string>, body: unknown, id = handoffId) => fetch(`${baseUrl}/api/v1/browser/handoffs/${id}`, {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
    });
    expect((await answer({}, { outcome: "done" })).status).toBe(403);
    expect((await answer({ origin: baseUrl }, { outcome: "maybe" })).status).toBe(400);
    expect((await answer({ origin: baseUrl }, { outcome: "done" }, "no-such-request")).status).toBe(404);
    const answered = await answer({ origin: baseUrl }, { outcome: "done" });
    expect(answered.status).toBe(200);
    expect(((await answered.json()) as WebBrowserStatus).handoffs).toEqual([]);
    await expect(waiting).resolves.toBe("done");
    await waitFor(() => frames.some((frame) => frame.type === "handoff.ended"));

    const fromPage = connection.handoff({ reason: "Approve the second factor." });
    await waitFor(() => frames.filter((frame) => frame.type === "handoff").length === 2);
    const second = frames.filter((frame) => frame.type === "handoff").at(-1);
    socket.send(JSON.stringify({ type: "handoff.resolve", session: turn.threadId, handoffId: second?.type === "handoff" ? second.handoffId : "", outcome: "cancelled" }));
    await expect(fromPage).resolves.toBe("cancelled");

    await connection.revoke();
    await expect(connection.describe()).rejects.toMatchObject({ code: "shared_browser_revoked" });
  });
});

function post(base: string, id: string, body: object, options: { origin?: string; instance?: string; route?: string } = {}) {
  const origin = options.origin ?? base;
  return fetch(`${base}/api/v1/threads/${id}/${options.route ?? "composer-submissions"}`, {
    method: "POST", headers: { "content-type": "application/json", ...(origin ? { origin } : {}),
      "X-Mono-Browser-Instance": options.instance ?? browserInstance }, body: JSON.stringify(body),
  });
}
const input = (browserMode: string) => ({ browserMode, text: "Review this example", submissionId: crypto.randomUUID() });
const detail = async (base: string, id: string) => (await fetch(`${base}/api/v1/threads/${id}`)).text();
function finish(index: number, finalText = "Done") {
  const stream = heldTurns[index]!;
  stream.enqueue(new TextEncoder().encode(`${JSON.stringify({ kind: "finish", finalText })}\n`));
  stream.close();
}

describe("browser dispatch admission", () => {
  it("round trips through a real operator, owner and both private grants without exposing the proof to the responder", async () => {
    let stateDir = "";
    let proof = "";
    const respond = vi.fn(async (_input: AgentRequestBase) => ({ text: "Example verified" }));
    const operator = await startTuiAdapter({ port: 0, responder: { respond }, browserIntent: {
      sourceId: "agent-one", async run(scope, metadata, run) {
        proof = scope.dispatchId;
        expect(JSON.stringify(metadata)).not.toContain(proof);
        const { commands, tool } = await grantBrowser(scope, stateDir);
        expect(commands.endpoint).not.toBe(tool.endpoint);
        expect(await tool.describe()).toMatchObject({ connected: true });
        return run();
      },
    } });
    try {
      const { handle, baseUrl } = await start(operator.baseUrl);
      stateDir = handle.stateDir;
      await connectExtension(baseUrl);
      const boot = await (await fetch(`${baseUrl}/api/v1/bootstrap`)).json() as { agents: { browserIntentInstance: string }[] };
      const instance = boot.agents[0]!.browserIntentInstance;
      const id = await createThread(baseUrl);
      const response = await post(baseUrl, id, input("shared"), { instance });
      expect(response.status).toBe(202);
      await waitFor(async () => (await detail(baseUrl, id)).includes("Example verified"));
      expect(proof).toHaveLength(43);
      expect(respond).toHaveBeenCalledOnce();
      expect(JSON.stringify(respond.mock.calls[0]![0])).not.toContain(proof);
      expect(await response.text()).not.toContain(proof);
      expect(await detail(baseUrl, id)).not.toContain(proof);
    } finally { await operator.stop(); }
  });

  it("requires exact Origin, known explicit mode and matching process, while off keeps legacy receipt identity", async () => {
    const { baseUrl, turnBodies } = await start();
    const id = await createThread(baseUrl);
    const { browserMode: _, ...plain } = input("off");
    const duplicate = await fetch(`${baseUrl}/api/v1/threads/${id}/composer-submissions`, {
      method: "POST", headers: { "content-type": "application/json", origin: baseUrl, "X-Mono-Browser-Instance": browserInstance },
      body: `{"browserMode":"off","browserMode":"shared","submissionId":"${plain.submissionId}","text":"Example"}`,
    });
    expect(duplicate.status).toBe(400);
    for (const body of [plain, input("future"), { ...input("off"), browserIntent: {} }, { ...input("shared"), dispatchId: "fake" }]) {
      expect((await post(baseUrl, id, body)).status).toBe(400);
    }
    for (const origin of ["", "https://example.org"]) expect((await post(baseUrl, id, input("shared"), { origin })).status).toBe(403);
    for (const route of ["turns", "submissions", "live-input"]) expect((await post(baseUrl, id, input("isolated"), { route })).status).toBe(400);
    for (const mode of ["shared", "isolated"]) expect((await post(baseUrl, id, input(mode))).status).toBe(409);
    await connectExtension(baseUrl);
    expect((await post(baseUrl, id, input("shared"), { instance: "old" })).status).toBe(409);
    const legacy = await post(baseUrl, id, plain, { route: "submissions" });
    const replay = await post(baseUrl, id, { ...plain, browserMode: "off" });
    expect(replay.status).toBe(202);
    expect(await replay.json()).toMatchObject({ submissionId: plain.submissionId, outcome: "turn" });
    expect(legacy.status).toBe(202);
    expect((await post(baseUrl, id, { ...plain, browserMode: "shared" })).status).toBe(409);
    expect(turnBodies).toHaveLength(1);
    expect(turnBodies[0]).not.toHaveProperty("browserIntent");
  });

  it("rejects forged fields, out-of-order grants, repeated phases and early capability use", async () => {
    const { baseUrl, turnBodies, handle } = await start();
    await connectExtension(baseUrl);
    await typedTurn(baseUrl, undefined, true);
    const scope = browserScope(turnBodies[0]!);
    const options = { stateDir: handle.stateDir };
    const refused = { code: "browser_turn_refused" };
    for (const key of Object.keys(scope)) {
      await expect(confirmWebBrowserTurn({ ...scope, [key]: "wrong" }, "claim", options)).rejects.toMatchObject(refused);
    }
    const grant = (client: "commands" | "tool") => createWebSharedBrowserClient({ ...scope, admission: scope, client }, options);
    await expect(grant("commands")).rejects.toMatchObject(refused);
    await confirmWebBrowserTurn(scope, "claim", options);
    await expect(confirmWebBrowserTurn(scope, "claim", options)).rejects.toMatchObject(refused);
    await expect(grant("tool")).rejects.toMatchObject(refused);
    const commands = await grant("commands");
    if (commands.status !== "connected") throw new Error("Missing commands grant");
    await expect(grant("commands")).rejects.toMatchObject(refused);
    await expect(confirmWebBrowserTurn(scope, "bind", options)).rejects.toMatchObject(refused);
    await expect(commands.describe()).rejects.toMatchObject({ code: "shared_browser_revoked" });
    await grant("tool");
    await expect(confirmWebBrowserTurn(scope, "bind", options)).rejects.toMatchObject(refused);
    finish(0, "Unbound output");
    await waitFor(async () => (await detail(baseUrl, scope.threadId)).includes("browser_binding_failed"));
    expect(await detail(baseUrl, scope.threadId)).not.toContain("Unbound output");
  });

  it.each(["before claim", "between grants", "before bind", "bound"])("revokes cancellation %s and refuses late work", async phase => {
    const { baseUrl, turnBodies, handle } = await start();
    await connectExtension(baseUrl);
    await typedTurn(baseUrl, undefined, true);
    const scope = browserScope(turnBodies[0]!);
    const options = { stateDir: handle.stateDir };
    if (phase !== "before claim") await confirmWebBrowserTurn(scope, "claim", options);
    const grant = (client: "commands" | "tool") => createWebSharedBrowserClient({ ...scope, admission: scope, client }, options);
    const commands = phase === "before claim" ? undefined : await grant("commands");
    if (phase === "before bind" || phase === "bound") await grant("tool");
    if (phase === "bound") await confirmWebBrowserTurn(scope, "bind", options);
    expect((await post(baseUrl, scope.threadId, {}, { route: "cancel" })).status).toBe(202);
    const terminal = await detail(baseUrl, scope.threadId);
    expect(terminal).toContain('"status":"cancelled"');
    expect(terminal).toContain('"code":"cancelled"');
    expect(terminal).not.toContain("browser_binding_failed");
    for (const attempt of [() => confirmWebBrowserTurn(scope, "claim", options), () => grant("tool"), () => confirmWebBrowserTurn(scope, "bind", options)]) {
      await expect(attempt()).rejects.toMatchObject({ code: "browser_turn_refused" });
    }
    if (commands?.status === "connected") await expect(commands.describe()).rejects.toMatchObject({ code: "shared_browser_revoked" });
  });

  it("queues either side of browser work separately, preserving order, isolated entitlement and receipt identity", async () => {
    const { baseUrl, turnBodies, handle, steers } = await start();
    const { socket } = await connectExtension(baseUrl);
    const { threadId: id } = await typedTurn(baseUrl);
    const shared = input("shared");
    const receipt = await post(baseUrl, id, shared);
    expect(await receipt.json()).toMatchObject({ outcome: "live-input" });
    expect((await post(baseUrl, id, shared)).status).toBe(202);
    expect((await post(baseUrl, id, { ...shared, browserMode: "isolated" })).status).toBe(409);
    finish(0);
    await waitFor(() => turnBodies.length === 2);
    const scope = browserScope(turnBodies[1]!);
    await grantBrowser(scope, handle.stateDir);
    expect((await post(baseUrl, id, input("isolated"))).status).toBe(202);
    expect((await post(baseUrl, id, input("off"))).status).toBe(202);
    const old = await post(baseUrl, id, { text: "One more" }, { route: "live-input" });
    expect(await old.json()).toMatchObject({ disposition: "queued" });
    finish(1);
    await waitFor(() => turnBodies.length === 3);
    socket.close();
    await waitFor(async () => !((await (await fetch(`${baseUrl}/api/v1/browser/status`)).json()) as WebBrowserStatus).connected);
    const isolated = browserScope(turnBodies[2]!);
    expect(isolated.mode).toBe("isolated");
    const options = { stateDir: handle.stateDir };
    await confirmWebBrowserTurn(isolated, "claim", options);
    const forged = { ...isolated, mode: "shared" as const };
    await expect(createWebSharedBrowserClient({ ...forged, admission: forged }, options)).rejects.toMatchObject({ code: "browser_turn_refused" });
    await confirmWebBrowserTurn(isolated, "bind", options);
    await expect(confirmWebBrowserTurn(isolated, "bind", options)).rejects.toMatchObject({ code: "browser_turn_refused" });
    finish(2);
    for (const index of [3, 4]) {
      await waitFor(() => turnBodies.length === index + 1);
      expect(turnBodies[index]).not.toHaveProperty("browserIntent");
      finish(index);
    }
    expect(steers).toEqual([]);
    expect((await post(baseUrl, id, shared, { instance: "stale" })).status).toBe(202);
    expect(turnBodies).toHaveLength(5);
  });

  it("delivers a process-job wake as a separate unmarked follow-up to a browser turn", async () => {
    const { handle, baseUrl, turnBodies, steers } = await start();
    await connectExtension(baseUrl);
    const { threadId } = await typedTurn(baseUrl, undefined, true);
    await grantBrowser(browserScope(turnBodies[0]!), handle.stateDir);
    const processJob = fakeProcessJob({ conversationId: `web:${threadId}`, state: "succeeded" });
    const wake = deliverWebNotification({
      sourceId: "agent-one", triggerKind: "job", deliveryKey: processJob.wake.deliveryKey, threadId, processJob,
      wakePrompt: "Inspect the completed worker result",
    }, { stateDir: handle.stateDir, timeoutMs: 3_000 });
    await waitFor(async () => (await detail(baseUrl, threadId)).includes(processJob.jobId));
    expect(turnBodies).toHaveLength(1);
    finish(0);
    await expect(wake).resolves.toMatchObject({ delivery: { delivered: true, disposition: "follow_up" } });
    expect(steers).toEqual([]);
    expect(turnBodies).toHaveLength(2);
    expect(turnBodies[1]).not.toHaveProperty("browserIntent");
    expect(webMetadata(turnBodies[1])).not.toHaveProperty("sharedBrowser");
  });

  it("invalidates an active and a queued shared dispatch on extension replacement without replay", async () => {
    const { baseUrl, turnBodies, handle } = await start();
    await connectExtension(baseUrl);
    const { threadId: id } = await typedTurn(baseUrl, undefined, true);
    const scope = browserScope(turnBodies[0]!);
    await confirmWebBrowserTurn(scope, "claim", { stateDir: handle.stateDir });
    const queued = input("shared");
    expect((await post(baseUrl, id, queued)).status).toBe(202);
    await connectExtension(baseUrl);
    await waitFor(async () => (await detail(baseUrl, id)).includes("browser_generation_changed"));
    await expect(createWebSharedBrowserClient({ ...scope, admission: scope }, { stateDir: handle.stateDir })).rejects.toMatchObject({ code: "browser_turn_refused" });
    expect((await post(baseUrl, id, queued)).status).toBe(202);
    expect(turnBodies).toHaveLength(1);
  });
});
