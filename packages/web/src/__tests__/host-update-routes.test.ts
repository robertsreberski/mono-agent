import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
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
    const secretPath = "/home/morgan/src/mono-agent/.git";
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
});
