import { EventEmitter } from "node:events";
import type { createServer, RequestListener } from "node:http";
import { expect, it, vi } from "vitest";
import { startOpenAIApiAdapter } from "../index.js";

function socket(address: string | null, port = 49213) {
  const server = Object.assign(new EventEmitter(), { listening: true, address: () => address === null ? null : { address, port }, closeIdleConnections: vi.fn(), closeAllConnections: vi.fn(), close: vi.fn((done: () => void) => done()) });
  const before = { writeHead: vi.fn(), end: vi.fn() };
  const factory = ((request: RequestListener) => Object.assign(server, {
    listen: (_port: number, _host: string, done: () => void) => {
      request({} as Parameters<RequestListener>[0], before as unknown as Parameters<RequestListener>[1]);
      done();
      return server;
    },
  })) as unknown as typeof createServer;
  return { server, before, factory };
}

it("attests the actual automatic socket and does not admit a request before verification", async () => {
  const fake = socket("127.0.0.1");
  const responder = vi.fn();
  const adapter = await startOpenAIApiAdapter({ host: "localhost", port: 0, responder: { respond: responder } }, fake.factory);
  expect(fake.before.writeHead).toHaveBeenCalledWith(503, { Connection: "close" });
  expect(responder).not.toHaveBeenCalled();
  expect(adapter.binding).toEqual({ address: "127.0.0.1", port: 49213, bearerRequired: false });
  await adapter.stop();
});

it("refuses a loopback name that resolves outside loopback without opt-in even if it has auth", async () => {
  const fake = socket("192.0.2.10");
  const responder = vi.fn();
  await expect(startOpenAIApiAdapter({ host: "localhost", apiKey: "synthetic-bearer", responder: { respond: responder } }, fake.factory)).rejects.toMatchObject({ code: "unsafe_host" });
  expect(fake.server.close).toHaveBeenCalled();
  expect(fake.before.writeHead).toHaveBeenCalledWith(503, { Connection: "close" });
  expect(responder).not.toHaveBeenCalled();
});

it.each([[null, 49213], ["example.com", 49213], ["127.0.0.1", 49100]] as const)("refuses an unverified TCP socket (%s, %i)", async (host, port) => {
  const fake = socket(host, port);
  await expect(startOpenAIApiAdapter({ host: "127.0.0.1", port: 49213, responder: { respond: vi.fn() } }, fake.factory)).rejects.toMatchObject({ code: "start_failed" });
  expect(fake.server.close).toHaveBeenCalled();
});

it("exposes only the auth posture of a verified non-loopback socket", async () => {
  const fake = socket("192.0.2.10");
  const adapter = await startOpenAIApiAdapter({ host: "192.0.2.10", port: 0, allowNonLoopback: true, apiKey: "synthetic-bearer", responder: { respond: vi.fn() } }, fake.factory);
  expect(adapter.binding).toEqual({ address: "192.0.2.10", port: 49213, bearerRequired: true });
  await adapter.stop();
});
