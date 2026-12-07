import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { request } from "node:http";
import { startWebServer } from "../server.js";
import type { WebHostUpdate, WebHostUpdateAdapter, WebHostUpdateStatus } from "../contracts.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function root() {
  const cache = new URL("../../node_modules/.cache/", import.meta.url).pathname;
  await mkdir(cache, { recursive: true });
  const path = await mkdtemp(join(cache, "host-update-routes-"));
  roots.push(path);
  return path;
}

const at = "2030-01-02T12:00:00.000Z";
const status: WebHostUpdateStatus = {
  channel: "nightly", channelSource: "default", enrollment: "default",
  install: { sourceKind: "existing-checkout", packageVersion: "1.2.3", build: { state: "attested", commit: "a".repeat(40), sourceState: "clean", completedAt: at } },
  target: { channel: "nightly", ref: "main", commit: "b".repeat(40) }, relation: "behind", availability: { state: "available" },
  changes: { kind: "commits", from: "a".repeat(40), to: "b".repeat(40), total: 1, truncated: false, commits: [{ commit: "b".repeat(40), subject: "<b>feat</b>: example" }] },
  rollout: { targetBuilt: false, restart: { state: "target_not_built", ownedRunning: 0, onTarget: 0, needsRestart: 0, unknown: 0 } },
  inventory: "launchd", services: [], lastCheckedAt: at, lastAttemptAt: at, stale: false, staleReason: null, error: null,
  autoCheck: true, allowConsoleApply: false, apply: { available: false, reasons: [{ code: "apply_unavailable", message: "Not available." }] },
};

async function serve(hostUpdate?: WebHostUpdateAdapter) {
  const path = await root();
  const server = await startWebServer({
    port: 0, host: "127.0.0.1", voice: false, stateDir: join(path, "web"), discoveryIntervalMs: 0, purgeIntervalMs: 0,
    discoverImpl: async () => [], ...(hostUpdate === undefined ? {} : { hostUpdate }),
  });
  const origin = new URL(server.url).origin;
  return { server, origin, url: `${server.url}api/v1/host/update` };
}

describe("host update routes", () => {
  it("answers an explicit unsupported status without an adapter", async () => {
    const { server, origin, url } = await serve();
    try {
      const read = await fetch(url, { headers: { "X-Mono-Agent-Web-Origin": origin } });
      expect(read.status).toBe(200);
      expect(read.headers.get("cache-control")).toContain("no-store");
      expect(await read.json()).toEqual({ update: { state: "unsupported", reason: "not_managed" }, checking: false });
      const check = await fetch(`${url}/check`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: "{}" });
      expect(check.status).toBe(200);
      expect(await check.json()).toEqual({ update: { state: "unsupported", reason: "not_managed" }, checking: false, checkError: null });
    } finally { await server.stop(); }
  });

  it("serves cached status and runs checks only on an exact-origin, empty-body POST", async () => {
    const ready: WebHostUpdate = { state: "ready", status };
    const adapter = { status: vi.fn(async () => ready), check: vi.fn(async () => ({ update: ready, checkError: null })), checking: vi.fn(() => false) };
    const { server, origin, url } = await serve(adapter);
    try {
      const read = await fetch(url, { headers: { "X-Mono-Agent-Web-Origin": origin } });
      expect(await read.json()).toEqual({ update: ready, checking: false });
      expect(adapter.check).not.toHaveBeenCalled();
      expect((await fetch(url)).status).toBe(403);
      expect((await fetch(url, { headers: { "X-Mono-Agent-Web-Origin": origin, "Sec-Fetch-Site": "cross-site" } })).status).toBe(403);

      const post = (headers: Record<string, string>, body = "{}") => fetch(`${url}/check`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body });
      expect((await post({})).status).toBe(403);
      expect((await post({ Origin: "https://foreign.invalid" })).status).toBe(403);
      expect((await post({ Origin: "not a url" })).status).toBe(403);
      expect((await post({ Origin: origin, "X-Mono-Agent-Web-Origin": "https://foreign.invalid" })).status).toBe(403);
      expect((await post({ Origin: origin }, '{"force":true}')).status).toBe(400);
      expect((await post({ Origin: origin }, "[]")).status).toBe(400);
      expect(adapter.check).not.toHaveBeenCalled();
      const checked = await post({ Origin: origin });
      expect(checked.status).toBe(200);
      expect(checked.headers.get("cache-control")).toContain("no-store");
      expect(await checked.json()).toEqual({ update: ready, checking: false, checkError: null });
      expect(adapter.check).toHaveBeenCalledTimes(1);
    } finally { await server.stop(); }
  });

  it("maps adapter failures to a fixed message and never leaks diagnostics", async () => {
    const secretPath = "/home/example/src/mono-agent/.git";
    const adapter: WebHostUpdateAdapter = {
      status: async () => { throw new Error(`fatal: ${secretPath} is corrupt`); },
      check: async () => { throw new Error(`fatal: ${secretPath} is corrupt`); },
      checking: () => false,
    };
    const { server, origin, url } = await serve(adapter);
    try {
      const read = await fetch(url, { headers: { "X-Mono-Agent-Web-Origin": origin } });
      expect(read.status).toBe(503);
      const readBody = await read.text();
      expect(readBody).toContain("host_update_unavailable");
      expect(readBody).not.toContain(secretPath);
      const check = await fetch(`${url}/check`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: "{}" });
      expect(check.status).toBe(503);
      expect(await check.text()).not.toContain(secretPath);
    } finally { await server.stop(); }
  });

  it("passes the adapter's in-flight state through and shares concurrent checks", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let inflight: Promise<{ update: WebHostUpdate; checkError: null }> | undefined;
    const runs = vi.fn();
    const adapter: WebHostUpdateAdapter = {
      status: async () => ({ state: "ready", status }),
      check: async () => {
        inflight ??= (async () => { runs(); await gate; return { update: { state: "ready", status } as WebHostUpdate, checkError: null }; })()
          .finally(() => { inflight = undefined; });
        return await inflight;
      },
      checking: () => inflight !== undefined,
    };
    const { server, origin, url } = await serve(adapter);
    try {
      const post = () => fetch(`${url}/check`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: "{}" });
      const first = post();
      const second = post();
      await vi.waitFor(() => expect(runs).toHaveBeenCalledTimes(1));
      expect(await (await fetch(url, { headers: { "X-Mono-Agent-Web-Origin": origin } })).json()).toMatchObject({ checking: true });
      release();
      expect((await first).status).toBe(200);
      expect((await second).status).toBe(200);
      expect(runs).toHaveBeenCalledTimes(1);
    } finally { await server.stop(); }
  });

  it("rejects query strings, read bodies and non-JSON or empty check bodies before reaching the adapter", async () => {
    const ready: WebHostUpdate = { state: "ready", status };
    const adapter = { status: vi.fn(async () => ready), check: vi.fn(async () => ({ update: ready, checkError: null })), checking: vi.fn(() => false) };
    const { server, origin, url } = await serve(adapter);
    const raw = (method: string, path: string, headers: Record<string, string>, body?: string) =>
      new Promise<{ status: number; cacheControl: string | undefined }>((resolve, reject) => {
        const target = new URL(path);
        const req = request({ host: target.hostname, port: target.port, path: path.slice(target.origin.length), method, headers }, (res) => {
          res.resume();
          res.on("end", () => resolve({ status: res.statusCode ?? 0, cacheControl: res.headers["cache-control"] }));
        });
        req.on("error", reject);
        if (body !== undefined) req.write(body);
        req.end();
      });
    try {
      const readHeaders = { "X-Mono-Agent-Web-Origin": origin };
      const postHeaders = { Origin: origin, "Content-Type": "application/json" };
      const rejected = [
        await raw("GET", `${url}?refresh=1`, readHeaders),
        await raw("GET", `${url}?`, readHeaders),
        await raw("GET", url, { ...readHeaders, "Content-Type": "application/json", "Content-Length": "2" }, "{}"),
        await raw("POST", `${url}/check?force=1`, { ...postHeaders, "Content-Length": "2" }, "{}"),
        await raw("POST", `${url}/check`, { ...postHeaders, "Content-Length": "0" }),
        await raw("POST", `${url}/check`, { Origin: origin, "Content-Type": "text/plain", "Content-Length": "2" }, "{}"),
        await raw("POST", `${url}/check`, { Origin: origin, "Content-Length": "2" }, "{}"),
        await raw("POST", `${url}/check`, { ...postHeaders, "Content-Length": "4" }, "null"),
        await raw("POST", `${url}/check`, { ...postHeaders, "Content-Length": "1" }, "{"),
        // Chunked framing with zero decoded bytes is still an empty body.
        await raw("POST", `${url}/check`, { ...postHeaders, "Transfer-Encoding": "chunked" }),
        await raw("POST", `${url}/check`, { ...postHeaders, "Transfer-Encoding": "chunked" }, ""),
        await raw("GET", url, { ...readHeaders, "Transfer-Encoding": "chunked" }, "{}"),
      ];
      for (const response of rejected) {
        expect(response.status).toBe(400);
        expect(response.cacheControl).toContain("no-store");
      }
      expect(adapter.status).not.toHaveBeenCalled();
      expect(adapter.check).not.toHaveBeenCalled();
      // A zero-byte chunked read is not a body.
      expect((await raw("GET", url, { ...readHeaders, "Transfer-Encoding": "chunked" })).status).toBe(200);
      expect(adapter.status).toHaveBeenCalledTimes(1);
      expect((await raw("POST", `${url}/check`, { ...postHeaders, "Transfer-Encoding": "chunked" }, "{}")).status).toBe(200);
      expect((await raw("POST", `${url}/check`, { ...postHeaders, "Content-Length": "2" }, "{}")).status).toBe(200);
      expect(adapter.check).toHaveBeenCalledTimes(2);
    } finally { await server.stop(); }
  });

  it("maps a synchronous adapter throw to the fixed 503", async () => {
    const adapter: WebHostUpdateAdapter = {
      status: () => { throw new Error("/home/example/private"); },
      check: () => { throw new Error("/home/example/private"); },
      checking: () => false,
    };
    const { server, origin, url } = await serve(adapter);
    try {
      const read = await fetch(url, { headers: { "X-Mono-Agent-Web-Origin": origin } });
      expect(read.status).toBe(503);
      expect(await read.text()).not.toContain("/home/example");
      const check = await fetch(`${url}/check`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: "{}" });
      expect(check.status).toBe(503);
      expect(check.headers.get("cache-control")).toContain("no-store");
    } finally { await server.stop(); }
  });

  it("reports a check that is still running when this POST's check finished", async () => {
    const ready: WebHostUpdate = { state: "ready", status };
    const adapter: WebHostUpdateAdapter = {
      status: async () => ready,
      check: async () => ({ update: ready, checkError: null }),
      // A scheduled check is still in flight on the host.
      checking: () => true,
    };
    const { server, origin, url } = await serve(adapter);
    try {
      const response = await fetch(`${url}/check`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: "{}" });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ update: ready, checking: true, checkError: null });
    } finally { await server.stop(); }
  });
});
