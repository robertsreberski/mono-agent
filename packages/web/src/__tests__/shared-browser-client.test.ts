import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";

import { CHROME_EXTENSION_ID } from "../browser-extension.js";
import type { ExtensionFrame, RelayFrame } from "../browser-relay/protocol.js";
import type { WebBrowserStatus } from "../contracts.js";
import { createWebSharedBrowserClient, deliverWebNotification } from "../notification-client.js";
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

async function start(): Promise<{ handle: WebServerHandle; baseUrl: string; turnBodies: Record<string, unknown>[] }> {
  const root = await temporaryRoot();
  cleanup.push(root);
  const staticDir = join(root, "static");
  await mkdir(staticDir, { recursive: true });
  await writeFile(join(staticDir, "index.html"), "<!doctype html><title>web</title>");
  const turnBodies: Record<string, unknown>[] = [];
  const handle = await startWebServer({
    host: "127.0.0.1", port: 0, stateDir: join(root, "state"), staticDir, discoveryIntervalMs: 0, purgeIntervalMs: 0,
    discoverImpl: async () => [fakeDiscoveredAgent()],
    fetchImpl: operatorFetch({
      onTurn: (body) => { turnBodies.push(body); },
      turns: () => new ReadableStream<Uint8Array>({ start(controller) { heldTurns.push(controller); } }),
    }),
  });
  servers.push(handle);
  return { handle, baseUrl: `http://127.0.0.1:${String(handle.port)}`, turnBodies };
}

async function createThread(baseUrl: string): Promise<string> {
  const created = await fetch(`${baseUrl}/api/v1/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceId: "agent-one" }) });
  return ((await created.json()) as { thread: { id: string } }).thread.id;
}

async function typedTurn(baseUrl: string, threadId?: string): Promise<{ threadId: string; turnId: string }> {
  const id = threadId ?? await createThread(baseUrl);
  const submitted = await fetch(`${baseUrl}/api/v1/threads/${id}/submissions`, {
    method: "POST", headers: { "content-type": "application/json", origin: baseUrl },
    body: JSON.stringify({ submissionId: crypto.randomUUID(), text: "Check the example site in my browser" }),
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
  it("is offered only on turns the owner typed, once the extension has connected", async () => {
    const { handle, baseUrl, turnBodies } = await start();
    await typedTurn(baseUrl);
    await waitFor(() => turnBodies.length === 1);
    expect(webMetadata(turnBodies[0])).toMatchObject({ consoleProjects: { schema: 1 } });
    expect(webMetadata(turnBodies[0])).not.toHaveProperty("sharedBrowser");

    const { socket } = await connectExtension(baseUrl);
    const typed = await typedTurn(baseUrl);
    await waitFor(() => turnBodies.length === 2);
    expect(webMetadata(turnBodies[1])).toMatchObject({ threadId: typed.threadId, turnId: typed.turnId, sharedBrowser: { schema: 1 } });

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

    // Chrome leaves: still offered (the extension was seen), but the grant says it is unavailable.
    socket.close();
    await waitFor(async () => !((await (await fetch(`${baseUrl}/api/v1/browser/status`)).json()) as WebBrowserStatus).connected);
    const later = await typedTurn(baseUrl);
    await waitFor(() => turnBodies.length === 4);
    expect(webMetadata(turnBodies[3])).toMatchObject({ sharedBrowser: { schema: 1 } });
    await expect(createWebSharedBrowserClient({ sourceId: "agent-one", ...later }, { stateDir: handle.stateDir }))
      .resolves.toEqual({ status: "unavailable", reason: "extension_not_connected" });
  });

  it("grants a CDP endpoint, reports the group, waits for a handoff answered in the console or the page, and revokes", async () => {
    const { handle, baseUrl } = await start();
    const { socket, frames } = await connectExtension(baseUrl);
    const turn = await typedTurn(baseUrl);
    const connection = await createWebSharedBrowserClient({ sourceId: "agent-one", ...turn }, { stateDir: handle.stateDir });
    if (connection.status !== "connected") throw new Error("expected a grant");
    expect(connection.endpoint).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/internal\/v1\/browser\/[A-Za-z0-9_-]{43}\/cdp$/u);
    expect(connection.group.title).toMatch(/^mono · .{1,24}$/u);
    await expect(connection.describe()).resolves.toEqual({
      connected: true, platform: null, group: connection.group, tabs: [], driver: "idle", handoff: null,
    });
    // The typed Browser tool gets its own capability for the same turn; the commands' grant is unchanged.
    const tool = await createWebSharedBrowserClient({ sourceId: "agent-one", ...turn, client: "tool" }, { stateDir: handle.stateDir });
    if (tool.status !== "connected") throw new Error("expected a tool grant");
    expect(tool.endpoint).not.toBe(connection.endpoint);
    const again = await createWebSharedBrowserClient({ sourceId: "agent-one", ...turn }, { stateDir: handle.stateDir });
    expect(again.status === "connected" ? again.endpoint : "").toBe(connection.endpoint);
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
