import { createServer } from "node:http";
import { chmod, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "undici";

import { confirmWebBrowserTurn, createWebSharedBrowserClient, deliverWebNotification, createWebAgentLogoClient, createWebConsoleToolClient } from "../notification-client.js";
import { prepareWebStatePaths } from "../state-paths.js";
import { fakeProcessJob, temporaryRoot } from "./helpers.js";

const cleanup: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(cleanup.splice(0).map(async (path) => rm(path, { recursive: true, force: true })));
});

async function writeIngressRecord(stateDir: string, overrides: Record<string, unknown> = {}): Promise<string> {
  const paths = await prepareWebStatePaths({ stateDir });
  await writeFile(paths.notificationIngress, JSON.stringify({
    schema: 1,
    pid: process.pid,
    instanceId: "fixture-instance",
    url: "http://127.0.0.1:45124/internal/v1/notifications",
    token: "a".repeat(43),
    updatedAt: "2026-07-21T09:00:00.000Z",
    ...overrides,
  }), { mode: 0o600 });
  return paths.notificationIngress;
}

it("uses only owner v2 browser admission and mint paths, refuses malformed confirmation and never mints for isolated", async () => {
  const base = await temporaryRoot(); cleanup.push(base);
  const stateDir = join(base, "state"); await writeIngressRecord(stateDir);
  const scope = { version: 1, mode: "isolated", sourceId: "agent-one", threadId: "thread-one", turnId: "turn-one", userMessageId: "message-one",
    instance: "generation-one", dispatchId: "D".repeat(43) } as const;
  const answer = { version: 1, mode: "isolated", dispatchId: scope.dispatchId, status: "confirmed", phase: "claim" };
  const fetchImpl = vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json(answer));
  const options = { stateDir, fetchImpl: fetchImpl as typeof fetch };
  await confirmWebBrowserTurn(scope, "claim", options);
  expect(fetchImpl).toHaveBeenCalledWith("http://127.0.0.1:45124/internal/v2/browser/admission", expect.objectContaining({
    headers: expect.objectContaining({ authorization: `Bearer ${"a".repeat(43)}` }), body: JSON.stringify({ ...scope, phase: "claim" }), redirect: "error",
  }));
  await expect(createWebSharedBrowserClient({ ...scope, admission: scope }, options)).rejects.toMatchObject({ code: "browser_turn_refused" });
  expect(fetchImpl).toHaveBeenCalledOnce();
  for (const patch of [{ phase: "bind" }, { mode: "shared" }, { version: 2 }, { dispatchId: "other" }, { endpoint: "private" }]) {
    fetchImpl.mockResolvedValueOnce(Response.json({ ...answer, ...patch }));
    await expect(confirmWebBrowserTurn(scope, "claim", options)).rejects.toMatchObject({ code: "browser_turn_refused" });
  }
  fetchImpl.mockResolvedValueOnce(Response.json({}, { status: 404 }));
  await expect(createWebSharedBrowserClient({ ...scope, admission: { ...scope, mode: "shared" } }, options)).rejects.toThrow();
  expect(fetchImpl.mock.calls.at(-1)?.[0]).toBe("http://127.0.0.1:45124/internal/v2/browser/turns");
  expect(JSON.parse(String(fetchImpl.mock.calls.at(-1)?.[1]?.body))).toEqual({ ...scope, mode: "shared", client: "commands" });
  expect(fetchImpl).toHaveBeenCalledTimes(7);
});

describe("deliverWebNotification", () => {
  it("distinguishes a pre-acceptance job validation refusal from other HTTP failures", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    await writeIngressRecord(stateDir);
    const processJob = fakeProcessJob({ conversationId: "web:thread-one" });
    const input = { sourceId: "agent-one", triggerKind: "job" as const,
      deliveryKey: processJob.wake.deliveryKey, threadId: "thread-one", processJob,
      wakePrompt: "Inspect the result." };
    const refusal = { error: { code: "invalid_notification", message: "processJob must be a strict process-job projection." } };
    await expect(deliverWebNotification(input, { stateDir, fetchImpl: async () =>
      Response.json(refusal, { status: 400 }) })).rejects.toMatchObject({ code: "notification_rejected" });
    await expect(deliverWebNotification(input, { stateDir, fetchImpl: async () =>
      Response.json(refusal, { status: 409 }) })).rejects.toMatchObject({ code: "notification_delivery_failed" });
    await expect(deliverWebNotification(input, { stateDir, fetchImpl: async () =>
      Response.json({ error: { code: "internal_error" } }, { status: 400 }) }))
      .rejects.toMatchObject({ code: "notification_delivery_failed" });
  });
  it("does not strip recovery metadata or retry an older strict ingress rejection", async () => {
    const base = await temporaryRoot(); cleanup.push(base); const stateDir = join(base, "state"); await writeIngressRecord(stateDir);
    const processJob = fakeProcessJob({ conversationId: "web:thread-one" });
    const fetchImpl = vi.fn(async (_input: unknown, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body))).toHaveProperty("wakeRecovery");
      return Response.json({ error: { code: "invalid_notification", message: "Notification body contains unsupported fields." } }, { status: 400 });
    });
    await expect(deliverWebNotification({ sourceId: "agent-one", triggerKind: "job", deliveryKey: processJob.wake.deliveryKey,
      threadId: "thread-one", processJob, wakePrompt: "Inspect child", wakeRecovery: { version: 1,
        token: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", notCrossed: [] } }, { stateDir, fetchImpl: fetchImpl as typeof fetch }))
      .rejects.toMatchObject({ code: "notification_rejected" });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
  it("reads the private loopback record and makes exactly one bounded authenticated attempt", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    await writeIngressRecord(stateDir);
    const calls: Array<{ input: string; init: RequestInit | undefined }> = [];
    const fetchImpl = (async (input, init) => {
      calls.push({ input: String(input), init });
      return Response.json({ threadId: "notification-one", duplicate: false }, { status: 201 });
    }) as typeof fetch;
    const input = {
      sourceId: "agent-one",
      triggerKind: "webhook" as const,
      deliveryKey: "webhook:digest:req-1:success",
      text: "Digest ready",
    };

    await expect(deliverWebNotification(input, { stateDir, fetchImpl }))
      .resolves.toEqual({ threadId: "notification-one", duplicate: false });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      input: "http://127.0.0.1:45124/internal/v1/notifications",
      init: {
        method: "POST",
        redirect: "error",
        headers: {
          authorization: `Bearer ${"a".repeat(43)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(input),
      },
    });
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("carries process-job rich reply parts through the authenticated ingress body", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    await writeIngressRecord(stateDir);
    let deliveredBody: unknown;
    const fetchImpl = (async (_input, init) => {
      deliveredBody = JSON.parse(String(init?.body)) as unknown;
      return Response.json({
        threadId: "thread-one",
        duplicate: false,
        delivery: { delivered: true, disposition: "follow_up" },
      }, { status: 201 });
    }) as typeof fetch;
    const processJob = fakeProcessJob({ conversationId: "web:thread-one" });
    const input = {
      sourceId: "agent-one",
      triggerKind: "job" as const,
      deliveryKey: processJob.wake.deliveryKey,
      threadId: "thread-one",
      processJob,
      wakePrompt: "Inspect the completed worker result.",
      parts: [{ type: "failure" as const, id: "job-failure", code: "artifact_missing" as const, message: "File expired." }],
    };

    await expect(deliverWebNotification(input, { stateDir, fetchImpl }))
      .resolves.toEqual({
        threadId: "thread-one",
        duplicate: false,
        delivery: { delivered: true, disposition: "follow_up" },
      });
    expect(deliveredBody).toEqual(input);
  });

  it("keeps job wake delivery under the explicit request deadline", async () => {
    const responseBody = JSON.stringify({
      threadId: "thread-one",
      duplicate: false,
      delivery: { delivered: true, disposition: "follow_up" },
    });
    let calls = 0;
    const server = createServer((request, response) => {
      request.resume();
      calls += 1;
      if (calls === 1) {
        const finish = setTimeout(() => {
          response.writeHead(201, { "content-type": "application/json" });
          response.end(responseBody);
        }, 1_500);
        response.once("close", () => clearTimeout(finish));
        return;
      }
      response.writeHead(201, { "content-type": "application/json" });
      response.write(responseBody.slice(0, 1));
      const finish = setTimeout(() => response.end(responseBody.slice(1)), 1_500);
      response.once("close", () => clearTimeout(finish));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    await writeIngressRecord(stateDir, {
      url: `http://127.0.0.1:${String(port)}/internal/v1/notifications`,
    });
    const previousDispatcher = getGlobalDispatcher();
    const testAgent = new Agent();
    setGlobalDispatcher(testAgent.compose(
      (dispatch) => (options, handler) => dispatch({
        ...options,
        headersTimeout: options.headersTimeout === 0 ? 0 : 100,
        bodyTimeout: options.bodyTimeout === 0 ? 0 : 100,
      }, handler),
    ));
    const processJob = fakeProcessJob({ conversationId: "web:thread-one" });
    try {
      await expect(deliverWebNotification({
        sourceId: "agent-one",
        triggerKind: "job",
        deliveryKey: processJob.wake.deliveryKey,
        threadId: "thread-one",
        processJob,
        wakePrompt: "Wait for the operator.",
      }, { stateDir, timeoutMs: 4_000 })).resolves.toMatchObject({
        delivery: { delivered: true, disposition: "follow_up" },
      });
      await expect(deliverWebNotification({
        sourceId: "agent-one",
        triggerKind: "job",
        deliveryKey: processJob.wake.deliveryKey,
        threadId: "thread-one",
        processJob,
        wakePrompt: "Wait for the operator.",
      }, { stateDir, timeoutMs: 4_000 })).resolves.toMatchObject({
        delivery: { delivered: true, disposition: "follow_up" },
      });
      expect(calls).toBe(2);
    } finally {
      setGlobalDispatcher(previousDispatcher);
      await testAgent.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error === undefined ? resolve() : reject(error)));
    }
  }, 10_000);

  it("still enforces the explicit host-wake request deadline", async () => {
    const server = createServer((request, response) => {
      request.resume();
      response.once("close", () => undefined);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    await writeIngressRecord(stateDir, {
      url: `http://127.0.0.1:${String(port)}/internal/v1/notifications`,
    });
    const processJob = fakeProcessJob({ conversationId: "web:thread-one" });
    try {
      await expect(deliverWebNotification({
        sourceId: "agent-one",
        triggerKind: "job",
        deliveryKey: processJob.wake.deliveryKey,
        threadId: "thread-one",
        processJob,
        wakePrompt: "Wait for the operator.",
      }, { stateDir, timeoutMs: 25 })).rejects.toMatchObject({
        code: "notification_ingress_timeout",
      });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error === undefined ? resolve() : reject(error)));
    }
  });

  it("fails closed for missing, permissive, symlinked, or non-loopback ingress records", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const input = {
      sourceId: "agent-one",
      triggerKind: "cron" as const,
      deliveryKey: "cron:daily:one:success",
      text: "Morning brief",
    };
    const fetchImpl = vi.fn<typeof fetch>();

    await expect(deliverWebNotification(input, { stateDir, fetchImpl }))
      .rejects.toMatchObject({ code: "notification_ingress_unavailable" });

    const ingressPath = await writeIngressRecord(stateDir);
    await chmod(ingressPath, 0o644);
    await expect(deliverWebNotification(input, { stateDir, fetchImpl }))
      .rejects.toMatchObject({ code: "notification_ingress_unavailable" });

    await rm(ingressPath);
    const target = join(base, "target.json");
    await writeFile(target, "{}", { mode: 0o600 });
    await symlink(target, ingressPath);
    await expect(deliverWebNotification(input, { stateDir, fetchImpl }))
      .rejects.toMatchObject({ code: "notification_ingress_unavailable" });

    await rm(ingressPath);
    await writeIngressRecord(stateDir, { url: "http://192.0.2.10/internal/v1/notifications" });
    await expect(deliverWebNotification(input, { stateDir, fetchImpl }))
      .rejects.toMatchObject({ code: "notification_ingress_unavailable" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});


describe("console tool callback client", () => {
  it("keeps discovery credentials out of operation bodies and never retries unknown delivery", async () => {
    const base = await temporaryRoot(); cleanup.push(base);
    const stateDir = join(base, "state");
    await writeIngressRecord(stateDir);
    const fetchImpl = vi.fn().mockResolvedValueOnce(Response.json({ capability: "b".repeat(43) })).mockRejectedValueOnce(new Error("http://secret/token"));
    const call = await createWebConsoleToolClient({ sourceId: "agent", threadId: "thread", turnId: "turn" }, { stateDir, fetchImpl });
    await expect(call({ operationId: "1234567890123456", tool: "ListProjects", args: {} })).rejects.toMatchObject({
      code: "console_tool_delivery_unknown", message: "Console delivery is unknown. Do not automatically retry this operation.",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[1]![1]).toMatchObject({ redirect: "error", headers: { authorization: `Bearer ${"b".repeat(43)}` } });
    expect(JSON.parse(fetchImpl.mock.calls[1]![1].body)).toEqual({ operationId: "1234567890123456", tool: "ListProjects", args: {} });
  });
});


it("uses a separate binary logo grant and does not retry an uncertain write", async () => {
  const base = await temporaryRoot(); cleanup.push(base);
  const stateDir = join(base, "state");
  await writeIngressRecord(stateDir);
  const fetchImpl = vi.fn().mockResolvedValueOnce(Response.json({ capability: "b".repeat(43) })).mockRejectedValueOnce(new Error("request dropped"));
  const write = await createWebAgentLogoClient({ sourceId: "alpha", threadId: "thread", turnId: "turn" }, { stateDir, fetchImpl });
  const bytes = Buffer.from([1, 2, 3]);
  await expect(write(bytes)).rejects.toMatchObject({ code: "console_tool_delivery_unknown", message: expect.stringContaining("do not automatically retry") });
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  expect(fetchImpl.mock.calls[1]).toEqual([expect.stringMatching(/\/internal\/v1\/console-tools\/agent-logo$/u), expect.objectContaining({
    method: "PUT", redirect: "error", headers: { authorization: `Bearer ${"b".repeat(43)}`, "content-type": "application/octet-stream" }, body: bytes,
  })]);
});
