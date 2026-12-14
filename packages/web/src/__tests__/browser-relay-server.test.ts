import { browserInstance, browserScope, grantBrowser } from "./browser-dispatch.js";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";

import { CHROME_EXTENSION_ID } from "../browser-extension.js";
import type { CdpMessage, ExtensionFrame, RelayFrame } from "../browser-relay/protocol.js";
import type { WebBrowserStatus } from "../contracts.js";
import { startWebServer, type WebServerHandle } from "../server.js";
import { prepareWebStatePaths } from "../state-paths.js";
import { FakeExtension } from "./browser-relay-fixtures.js";
import { fakeDiscoveredAgent, operatorFetch, temporaryRoot } from "./helpers.js";

const dispatches = new Map<string, Record<string, unknown>>();
const cleanup: string[] = [];
const servers: WebServerHandle[] = [];
const sockets: WebSocket[] = [];
const heldTurns: ReadableStreamDefaultController<Uint8Array>[] = [];

afterEach(async () => {
  dispatches.clear();
  for (const socket of sockets.splice(0)) socket.terminate();
  // A held operator stream would keep the service's turn (and its stop) open.
  for (const stream of heldTurns.splice(0)) {
    try { stream.close(); } catch { /* already finished */ }
  }
  await Promise.all(servers.splice(0).map(async (server) => server.stop()));
  await Promise.all(cleanup.splice(0).map(async (path) => rm(path, { recursive: true, force: true })));
});

const EXTENSION_ORIGIN = `chrome-extension://${CHROME_EXTENSION_ID}`;

interface Started {
  readonly handle: WebServerHandle;
  readonly baseUrl: string;
  readonly finishTurn: () => void;
}

async function start(): Promise<Started> {
  const root = await temporaryRoot();
  cleanup.push(root);
  const staticDir = join(root, "static");
  await mkdir(staticDir, { recursive: true });
  await writeFile(join(staticDir, "index.html"), "<!doctype html><title>web</title>");
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  const handle = await startWebServer({
    host: "127.0.0.1",
    port: 0,
    stateDir: join(root, "state"),
    staticDir,
    discoveryIntervalMs: 0,
    purgeIntervalMs: 0,
    discoverImpl: async () => [fakeDiscoveredAgent()],
    fetchImpl: operatorFetch({
      browserInstance,
      onTurn: body => { if (body.browserIntent) dispatches.set(browserScope(body).turnId, body); },
      turns: () => new ReadableStream<Uint8Array>({ start(controller) { streams.push(controller); heldTurns.push(controller); } }),
    }),
  });
  servers.push(handle);
  return {
    handle,
    baseUrl: `http://127.0.0.1:${String(handle.port)}`,
    finishTurn: () => {
      const stream = streams.shift();
      stream?.enqueue(new TextEncoder().encode(`${JSON.stringify({ kind: "finish", finalText: "Done" })}\n`));
      stream?.close();
    },
  };
}

/** A live web turn, started the way the console starts one. */
async function startTurn(baseUrl: string, shared = false): Promise<{ threadId: string; turnId: string }> {
  const created = await fetch(`${baseUrl}/api/v1/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceId: "agent-one" }) });
  const threadId = ((await created.json()) as { thread: { id: string } }).thread.id;
  const submitted = await fetch(`${baseUrl}/api/v1/threads/${threadId}/${shared ? "composer-submissions" : "submissions"}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: baseUrl, ...(shared ? { "X-Mono-Browser-Instance": browserInstance } : {}) },
    body: JSON.stringify({ ...(shared ? { browserMode: "shared" } : {}), submissionId: crypto.randomUUID(), text: "Use the shared browser" }),
  });
  expect(submitted.status).toBe(202);
  const turnId = ((await submitted.json()) as { turn: { id: string } }).turn.id;
  return { threadId, turnId };
}

async function ingress(handle: WebServerHandle): Promise<{ origin: string; token: string }> {
  const paths = await prepareWebStatePaths({ stateDir: handle.stateDir });
  const record = JSON.parse(await readFile(paths.notificationIngress, "utf8")) as { url: string; token: string };
  return { origin: new URL(record.url).origin, token: record.token };
}

async function mint(handle: WebServerHandle, scope: { sourceId: string; threadId: string; turnId: string }): Promise<Record<string, unknown>> {
  const body = dispatches.get(scope.turnId);
  if (body) {
    const { commands } = await grantBrowser(browserScope(body), handle.stateDir);
    return { httpStatus: 200, ...commands, capability: new URL(commands.endpoint).pathname.split("/").at(-2) };
  }
  const { origin, token } = await ingress(handle);
  const response = await fetch(`${origin}/internal/v1/browser/turns`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(scope),
  });
  return { httpStatus: response.status, ...(await response.json() as Record<string, unknown>) };
}

/** The extension side over a real socket, driven by the in-memory fake's session logic. */
async function connectExtension(baseUrl: string, protocol = 1, features?: readonly ("focus" | "probe" | "share")[]): Promise<{ socket: WebSocket; fake: FakeExtension; frames: RelayFrame[] }> {
  const socket = new WebSocket(`${baseUrl.replace("http", "ws")}/api/v1/browser/extension`, { origin: EXTENSION_ORIGIN });
  sockets.push(socket);
  const frames: RelayFrame[] = [];
  const fake = new FakeExtension((frame: ExtensionFrame) => socket.send(JSON.stringify(frame)));
  socket.on("message", (data) => {
    const frame = JSON.parse(String(data)) as RelayFrame;
    frames.push(frame);
    fake.receive(frame);
  });
  await new Promise<void>((resolve, reject) => { socket.once("open", () => resolve()); socket.once("error", reject); });
  fake.hello(protocol, features);
  return { socket, fake, frames };
}

class WsCdp {
  readonly events: CdpMessage[] = [];
  private readonly pending = new Map<number, (message: CdpMessage) => void>();
  private nextId = 1;
  readonly closed: Promise<{ code: number; reason: string }>;

  constructor(readonly socket: WebSocket) {
    socket.on("message", (data) => {
      const message = JSON.parse(String(data)) as CdpMessage;
      const resolve = message.id === undefined ? undefined : this.pending.get(message.id);
      if (resolve === undefined) this.events.push(message);
      else { this.pending.delete(message.id!); resolve(message); }
    });
    this.closed = new Promise((resolve) => socket.once("close", (code, reason) => resolve({ code, reason: String(reason) })));
  }

  static async open(endpoint: string): Promise<WsCdp> {
    const socket = new WebSocket(endpoint);
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => { socket.once("open", () => resolve()); socket.once("error", reject); });
    return new WsCdp(socket);
  }

  command(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<CdpMessage> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.socket.send(JSON.stringify({ id, method, ...(params === undefined ? {} : { params }), ...(sessionId === undefined ? {} : { sessionId }) }));
    });
  }

  async ok(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<Record<string, unknown>> {
    const response = await this.command(method, params, sessionId);
    if (response.error !== undefined) throw new Error(`${method}: ${response.error.message}`);
    return response.result ?? {};
  }
}

/** Status code of a raw upgrade attempt (101 on success). */
function upgradeStatus(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, {
      headers: {
        connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13",
        "sec-websocket-key": randomBytes(16).toString("base64"), ...headers,
      },
    });
    request.once("upgrade", (_response, socket) => { socket.destroy(); resolve(101); });
    request.once("response", (response) => { response.resume(); resolve(response.statusCode ?? 0); });
    request.once("error", reject);
    request.end();
  });
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting.");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("browser relay over the console's real sockets", () => {
  it("requires owner authorization on exact ingress routes and never accepts a legacy mint for a live positive turn", async () => {
    const { handle, baseUrl } = await start();
    const { frames } = await connectExtension(baseUrl);
    await waitFor(() => frames.some(frame => frame.type === "welcome"));
    const turn = await startTurn(baseUrl, true);
    const scope = browserScope(dispatches.get(turn.turnId)!);
    const { origin, token } = await ingress(handle);
    const call = (path: string, patch: Record<string, string> = {}, body = JSON.stringify({ ...scope, phase: "claim" })) =>
      fetch(`${origin}${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...patch }, body });
    for (const path of ["/internal/v2/browser/admission", "/internal/v2/browser/turns"]) {
      expect((await call(path, { authorization: "" })).status).toBe(401);
      expect((await call(path, { origin: baseUrl })).status).toBe(403);
      expect((await call(`${path}?unused=1`)).status).toBe(400);
      const malformed = await call(path, {}, `{"broken":${scope.dispatchId}`);
      expect(malformed.status).toBe(403);
      expect(await malformed.text()).not.toContain(scope.dispatchId);
    }
    expect((await call("/internal/v1/browser/turns", {}, JSON.stringify({ ...turn, sourceId: "agent-one" }))).status).toBe(403);
    const claim = await call("/internal/v2/browser/admission");
    expect(claim.status).toBe(200);
    expect(claim.headers.get("cache-control")).toContain("no-store");
  });

  it("admits only the pinned extension origin from a loopback Host on the public server", async () => {
    const { baseUrl } = await start();
    const path = `${baseUrl}/api/v1/browser/extension`;
    expect(await upgradeStatus(path, { origin: EXTENSION_ORIGIN })).toBe(101);
    expect(await upgradeStatus(path, {})).toBe(403);
    expect(await upgradeStatus(path, { origin: baseUrl })).toBe(403);
    expect(await upgradeStatus(path, { origin: `chrome-extension://${"a".repeat(32)}` })).toBe(403);
    expect(await upgradeStatus(path, { origin: EXTENSION_ORIGIN, host: "console.example.ts.net" })).toBe(403);
    expect(await upgradeStatus(`${baseUrl}/api/v1/events`, { origin: EXTENSION_ORIGIN })).toBe(404);
  });

  it("closes an extension that speaks another protocol version, with a reason", async () => {
    const { baseUrl } = await start();
    const { socket, frames } = await connectExtension(baseUrl, 2);
    const closed = await new Promise<{ code: number }>((resolve) => socket.once("close", (code) => resolve({ code })));
    expect(closed.code).toBe(4426);
    expect(frames).toEqual([{ type: "error", error: { code: "protocol_unsupported", message: expect.stringContaining("protocol 1") } }]);
    // Set-up can say what to reload, not just "not connected".
    const status = await (await fetch(`${baseUrl}/api/v1/browser/status`)).json() as WebBrowserStatus;
    expect(status).toMatchObject({ connected: false, refused: { version: "0.0.0-test", protocol: 2, at: expect.any(String) } });
  });

  it("reports a worker's build fingerprint from its hello, and admits a malformed one as an older build would be", async () => {
    const { baseUrl } = await start();
    const hello = async (extension: Record<string, unknown>): Promise<{ socket: WebSocket; status: WebBrowserStatus }> => {
      const socket = new WebSocket(`${baseUrl.replace("http", "ws")}/api/v1/browser/extension`, { origin: EXTENSION_ORIGIN });
      sockets.push(socket);
      const welcomed = new Promise<RelayFrame>((resolve) => socket.once("message", (data) => resolve(JSON.parse(String(data)) as RelayFrame)));
      await new Promise<void>((resolve, reject) => { socket.once("open", () => resolve()); socket.once("error", reject); });
      socket.send(JSON.stringify({ type: "hello", protocol: 1, extension }));
      expect(await welcomed).toMatchObject({ type: "welcome", protocol: 1 });
      return { socket, status: await (await fetch(`${baseUrl}/api/v1/browser/status`)).json() as WebBrowserStatus };
    };
    const build = "fedcba9876543210".repeat(4);
    const current = await hello({ version: "0.0.0-test", features: ["focus"], build });
    expect(current.status.extension).toMatchObject({ version: "0.0.0-test", features: ["focus"], build });
    const odd = await hello({ version: "0.0.0-test", features: ["focus"], build: build.toUpperCase() });
    expect(odd.status.extension).toMatchObject({ version: "0.0.0-test" });
    expect(odd.status.extension).not.toHaveProperty("build");
    expect(odd.socket.readyState).toBe(WebSocket.OPEN);
  });

  it("tests the connection on the user's request from this exact console origin, and tells an older extension to reload", async () => {
    const { baseUrl } = await start();
    const test = async (headers: Record<string, string>) => await fetch(`${baseUrl}/api/v1/browser/test`, {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}",
    });
    expect((await test({ origin: baseUrl })).status).toBe(409);
    const old = await connectExtension(baseUrl);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const outdated = await test({ origin: baseUrl });
    expect(outdated.status).toBe(409);
    expect(await outdated.json()).toMatchObject({ error: { code: "browser_extension_outdated" } });
    old.socket.close();
    const { frames } = await connectExtension(baseUrl, 1, ["focus", "probe"]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await test({})).status).toBe(403);
    expect((await test({ origin: "http://evil.example" })).status).toBe(403);
    const answered = await test({ origin: baseUrl });
    expect(answered.status).toBe(200);
    expect(answered.headers.get("cache-control")).toBe("no-store");
    const result = await answered.json() as Record<string, unknown>;
    const status = await (await fetch(`${baseUrl}/api/v1/browser/status`)).json() as WebBrowserStatus;
    expect(result).toEqual({
      extension: { version: "0.0.0-test", protocol: 1, connectedAt: status.extension!.connectedAt, platform: "mac", features: ["focus", "probe"] },
      roundTripMs: expect.any(Number), permissions: ["debugger", "tabs"], hostAccess: "all",
    });
    // One probe frame, and nothing for any conversation.
    expect(frames.filter((frame) => frame.type !== "welcome")).toEqual([{ type: "probe", requestId: expect.any(String) }]);
  });

  it("runs a turn-bound agent CDP session end to end and revokes it when the turn ends", async () => {
    const { handle, baseUrl, finishTurn } = await start();
    // Before the extension has ever connected, turns are not offered shared Chrome at all.
    const early = await startTurn(baseUrl);
    await expect(mint(handle, { sourceId: "agent-one", ...early })).resolves.toMatchObject({ httpStatus: 403, error: { code: "console_tool_revoked" } });
    finishTurn();

    const events: string[] = [];
    const sse = await fetch(`${baseUrl}/api/v1/events`);
    const reader = sse.body!.getReader();
    void (async () => {
      const decoder = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        events.push(decoder.decode(value));
      }
    })().catch(() => undefined);

    const { fake, frames } = await connectExtension(baseUrl);
    await waitFor(() => frames.some((frame) => frame.type === "welcome"));
    expect(frames[0]).toEqual({ type: "welcome", protocol: 1, heartbeatMs: 20_000, features: ["share"] });
    const turn = await startTurn(baseUrl, true);
    const scope = { sourceId: "agent-one", ...turn };
    const minted = await mint(handle, scope);
    expect(minted).toMatchObject({ httpStatus: 200, status: "connected", capability: expect.any(String), group: { title: "mono · Use the shared browser" } });
    const { origin } = await ingress(handle);
    expect(minted.endpoint).toBe(`${origin.replace("http", "ws")}/internal/v1/browser/${String(minted.capability)}/cdp`);
    // Owner-only issuance.
    const anonymous = await fetch(`${origin}/internal/v1/browser/turns`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(scope) });
    expect(anonymous.status).toBe(401);

    const agent = await WsCdp.open(String(minted.endpoint));
    await agent.ok("Target.setDiscoverTargets", { discover: true });
    expect(await agent.ok("Target.getTargets")).toEqual({ targetInfos: [] });
    const { targetId } = await agent.ok("Target.createTarget", { url: "http://127.0.0.1:4000/conv-a-page" }) as { targetId: string };
    const { sessionId } = await agent.ok("Target.attachToTarget", { targetId, flatten: true }) as { sessionId: string };
    await agent.ok("Page.navigate", { url: "http://127.0.0.1:4000/conv-a-page" }, sessionId);
    await agent.ok("Input.insertText", { text: "Morgan" }, sessionId);
    await agent.ok("Input.dispatchMouseEvent", { type: "mouseReleased", x: 4, y: 5 }, sessionId);
    expect(await agent.ok("Runtime.evaluate", { expression: "document.title" }, sessionId)).toEqual({ result: { type: "string", value: "clicked Morgan" } });
    expect(fake.sessions.get(turn.threadId)?.group).toEqual({ title: "mono · Use the shared browser" });

    const status = await (await fetch(`${baseUrl}/api/v1/browser/status`)).json() as WebBrowserStatus;
    expect(status).toEqual({
      connected: true,
      extension: { version: "0.0.0-test", protocol: 1, connectedAt: expect.any(String), features: [] },
      groups: [{ threadId: turn.threadId, tabCount: 1, sharedTabCount: 0, agentConnected: true, driver: "agent" }],
      handoffs: [],
    });

    // The owner's console reads one group (POST with the exact Origin), shows a tab, and takes a screenshot of it.
    const view = (path: string, body: unknown, headers: Record<string, string> = { origin: baseUrl }) => fetch(`${baseUrl}/api/v1/browser/threads/${turn.threadId}${path}`, {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
    });
    expect((await view("", {}, {})).status).toBe(403);
    const detailResponse = await view("", {});
    expect(detailResponse.headers.get("cache-control")).toBe("no-store");
    expect(await detailResponse.json()).toMatchObject({
      connected: true, sessionOpen: true, platform: null, features: [],
      tabs: [{ targetId, title: "clicked Morgan", host: "127.0.0.1", origin: "agent", active: true, userDriving: false }],
    });
    expect((await fetch(`${baseUrl}/api/v1/browser/threads/thread-unknown`, { method: "POST", headers: { "content-type": "application/json", origin: baseUrl }, body: "{}" })).status).toBe(404);
    expect((await view("/focus", { targetId })).status).toBe(409);
    expect((await view("/focus", { targetId: "x y" })).status).toBe(400);
    expect((await view("/screenshot", { targetId }, {})).status).toBe(403);
    expect((await view("/screenshot", { targetId, extra: true })).status).toBe(400);
    const shot = await view("/screenshot", { targetId });
    expect(shot.status).toBe(200);
    expect(shot.headers.get("content-type")).toBe("image/jpeg");
    expect(shot.headers.get("cache-control")).toBe("no-store");
    const bytes = new Uint8Array(await shot.arrayBuffer());
    expect([bytes[0], bytes[1]]).toEqual([0xff, 0xd8]);
    expect((await view("/screenshot", { targetId })).status).toBe(429);
    expect(events.join("")).not.toContain("synthetic");
    await waitFor(() => events.join("").includes("event: browser.changed"));
    expect(events.join("")).toMatch(/event: browser\.changed\ndata: .*"connected":true/u);

    // The turn ends: the socket is closed and the capability no longer upgrades.
    finishTurn();
    await expect(agent.closed).resolves.toEqual({ code: 4403, reason: "The turn that opened shared Chrome has ended." });
    expect(await upgradeStatus(String(minted.endpoint).replace("ws", "http"), {})).toBe(401);
    await reader.cancel();
  });

  it("keeps agent sockets on the loopback ingress only and fails explicitly when Chrome leaves mid-turn", async () => {
    const { handle, baseUrl } = await start();
    const { socket } = await connectExtension(baseUrl);
    await waitFor(async () => ((await (await fetch(`${baseUrl}/api/v1/browser/status`)).json()) as WebBrowserStatus).connected);
    const turn = await startTurn(baseUrl, true);
    const minted = await mint(handle, { sourceId: "agent-one", ...turn });
    const endpoint = String(minted.endpoint);
    const http = endpoint.replace("ws", "http");
    expect(await upgradeStatus(http, { origin: baseUrl })).toBe(403);
    expect(await upgradeStatus(http, { host: `localhost:${new URL(http).port}` })).toBe(403);
    expect(await upgradeStatus(http.replace(String(minted.capability), "A".repeat(43)), {})).toBe(401);
    // Never on the public console port.
    expect(await upgradeStatus(`${baseUrl}/internal/v1/browser/${String(minted.capability)}/cdp`, {})).toBe(404);

    const agent = await WsCdp.open(endpoint);
    await agent.ok("Target.setDiscoverTargets", { discover: true });
    socket.close();
    await waitFor(async () => !((await (await fetch(`${baseUrl}/api/v1/browser/status`)).json()) as WebBrowserStatus).connected);
    await expect(agent.closed).resolves.toMatchObject({ code: 4403 });
    await waitFor(async () => (await (await fetch(`${baseUrl}/api/v1/threads/${turn.threadId}`)).text()).includes("browser_session_ended"));
    // Neither the old dispatch nor its revoked socket can be reused.
    await expect(mint(handle, { sourceId: "agent-one", ...turn })).rejects.toMatchObject({ code: "browser_turn_refused" });
  });

  it("tells the extension when a conversation is archived or deleted (D2)", async () => {
    const { baseUrl, finishTurn } = await start();
    const { frames } = await connectExtension(baseUrl);
    await waitFor(async () => ((await (await fetch(`${baseUrl}/api/v1/browser/status`)).json()) as WebBrowserStatus).connected);
    const turn = await startTurn(baseUrl);
    finishTurn();
    await waitFor(async () => ((await (await fetch(`${baseUrl}/api/v1/threads/${turn.threadId}`)).json()) as { thread: { runState: { status: string } } }).thread.runState.status !== "running");
    const patch = (archived: boolean) => fetch(`${baseUrl}/api/v1/threads/${turn.threadId}`, {
      method: "PATCH", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ archived }),
    });
    expect((await patch(true)).status).toBe(200);
    await waitFor(async () => frames.some((frame) => frame.type === "session.ended"));
    expect(frames.filter((frame) => frame.type === "session.ended")).toEqual([{ type: "session.ended", session: turn.threadId, reason: "archived" }]);
    expect((await patch(false)).status).toBe(200);
    expect((await patch(true)).status).toBe(200);
    await waitFor(async () => frames.filter((frame) => frame.type === "session.ended").length === 2);
    // Deleting an archived conversation adds nothing: its group is already grey.
    expect((await fetch(`${baseUrl}/api/v1/threads/${turn.threadId}`, { method: "DELETE", headers: { origin: baseUrl } })).status).toBe(204);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(frames.filter((frame) => frame.type === "session.ended").map((frame) => (frame as { reason: string }).reason)).toEqual(["archived", "archived"]);
  });

  it("lets the side panel share only with an existing, unarchived conversation of the agent it names", async () => {
    const { baseUrl } = await start();
    const { fake, frames } = await connectExtension(baseUrl);
    await waitFor(() => frames.some((frame) => frame.type === "welcome"));
    expect(frames.find((frame) => frame.type === "welcome")).toMatchObject({ features: ["share"] });
    const created = await fetch(`${baseUrl}/api/v1/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceId: "agent-one" }) });
    const threadId = ((await created.json()) as { thread: { id: string } }).thread.id;
    const answers = () => frames.filter((frame): frame is Extract<RelayFrame, { type: "share.ready" }> => frame.type === "share.ready");
    fake.prepareShare(threadId, "agent-two", "wrong-agent");
    fake.prepareShare("thread-unknown", "agent-one", "unknown");
    await waitFor(() => answers().length === 2);
    expect(answers().map((frame) => [frame.requestId, frame.ok, frame.error?.code])).toEqual([["wrong-agent", false, "thread_unavailable"], ["unknown", false, "thread_unavailable"]]);
    // No turn has run in this conversation, yet sharing opens its group's session.
    fake.prepareShare(threadId, "agent-one", "ok");
    await waitFor(() => answers().length === 3);
    expect(answers()[2]).toEqual({ type: "share.ready", session: threadId, requestId: "ok", ok: true });
    expect(frames.find((frame) => frame.type === "session.open")).toMatchObject({ session: threadId, group: { title: expect.stringMatching(/^mono · /u) } });
    const archived = await fetch(`${baseUrl}/api/v1/threads/${threadId}`, {
      method: "PATCH", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ archived: true }),
    });
    expect(archived.status).toBe(200);
    fake.prepareShare(threadId, "agent-one", "archived");
    await waitFor(() => answers().length === 4);
    expect(answers()[3]).toMatchObject({ requestId: "archived", ok: false, error: { code: "thread_unavailable" } });
  });
});
