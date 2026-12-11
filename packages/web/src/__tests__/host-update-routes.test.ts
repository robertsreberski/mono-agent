import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { request } from "node:http";
import { startWebServer } from "../server.js";
import type { StartWebServerOptions } from "../server.js";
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

async function serve(hostUpdate?: WebHostUpdateAdapter, options: Pick<StartWebServerOptions, "logger" | "env"> = {}) {
  const path = await root();
  const server = await startWebServer({
    port: 0, host: "127.0.0.1", voice: false, stateDir: join(path, "web"), discoveryIntervalMs: 0, purgeIntervalMs: 0,
    ...options, discoverImpl: async () => [], ...(hostUpdate === undefined ? {} : { hostUpdate }),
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

  it("serves typed readiness reasons and an operation's typed cause as the adapter built them; older shapes stay valid", async () => {
    const blocked: WebHostUpdateStatus = {
      ...status, allowConsoleApply: true,
      apply: {
        available: false, mode: "first-move",
        unverified: ["The target's history against the installed release (verified when the move starts)."],
        reasons: [
          { code: "inventory_incomplete", message: "The host could not verify the full service roster.", remedy: "Adopt or stop each listed service, then check again.",
            services: [{ id: "svc_0000000000000009", displayName: "orbit", reason: "orphaned controller: the controller CLI it records no longer exists (its install or checkout was removed)" }] },
          { code: "checkout_dirty", message: "The source checkout has local changes.", remedy: "Commit, stash or remove them on the host, then check again." },
        ],
      },
    };
    const operation = {
      operationId: "op-0123456789abcdef", kind: "move" as const, target: { channel: "nightly" as const, commit: "b".repeat(40) }, updatedAt: at,
      stage: "creating-clone" as const, result: "failed" as const, services: [],
      failure: { code: "build_tool_unavailable", message: "No usable pnpm was available for the build, and the updater could not install one.", remedy: "Run mono-agent update status on the host." },
    };
    for (const update of [{ state: "ready", status: blocked }, { state: "ready", status }] as const) {
      const adapter = { status: vi.fn(async () => update), check: vi.fn(async () => ({ update, checkError: null })), checking: vi.fn(() => false), operation: vi.fn(async () => operation) };
      const { server, origin, url } = await serve(adapter);
      try {
        const read = await fetch(url, { headers: { "X-Mono-Agent-Web-Origin": origin } });
        const body = await read.json();
        expect(body).toEqual({ update, checking: false });
        expect(JSON.stringify(body)).not.toMatch(/\/Users\/|\/home\/|com\.mono-agent|_authToken/u);
        const progress = await fetch(`${url}/operation`, { headers: { "X-Mono-Agent-Web-Origin": origin } });
        expect(await progress.json()).toEqual({ operation });
      } finally { await server.stop(); }
    }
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

const input = {
  confirmed: true, selection: { agents: ["svc_0000000000000001"], console: false },
  expectedTarget: { channel: "stable", version: "1.3.0", commit: "b".repeat(40), checkedAt: at },
} as const;
const readOnlyAdapter = {
  status: async (): Promise<WebHostUpdate> => ({ state: "ready", status }),
  check: async () => ({ update: { state: "ready", status } as const, checkError: null }),
  checking: () => false,
};

it("requires the browser's exact Origin and strictly parses apply before invoking the adapter", async () => {
  const apply = vi.fn(async () => ({ result: "accepted", operationId: "op-0000000000000001" }) as const);
  const { server, origin, url } = await serve({ ...readOnlyAdapter, apply });
  try {
    const post = (body: unknown, headers: Record<string, string> = { Origin: origin }, suffix = "") => fetch(`${url}/apply${suffix}`, {
      method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
    });
    const { version: _, ...missingVersion } = input.expectedTarget;
    for (const response of await Promise.all([
      post(input, { "X-Mono-Agent-Web-Origin": origin }),
      post(input, { Origin: "https://foreign.invalid", "X-Mono-Agent-Web-Origin": origin }),
    ])) {
      expect(response.status).toBe(403);
      expect(response.headers.get("cache-control")).toContain("no-store");
    }
    for (const response of await Promise.all([
      post(input, { Origin: origin }, "?target=main"), post(input, { Origin: origin, "Content-Type": "text/plain" }),
      post({ ...input, confirmed: false }), post({ ...input, selection: { all: true, console: false } }),
      post({ ...input, selection: { agents: [], console: false } }),
      post({ ...input, selection: { agents: ["com.mono-agent.atlas"], console: true } }),
      post({ ...input, selection: { agents: ["svc_0000000000000001", "svc_0000000000000001"], console: false } }),
      post({ ...input, expectedTarget: missingVersion }), post({ ...input, expectedTarget: { ...input.expectedTarget, ref: "refs/heads/main" } }),
      post({ ...input, expectedTarget: { ...input.expectedTarget, checkedAt: "yesterday" } }),
    ])) {
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toContain("no-store");
    }
    expect(apply).not.toHaveBeenCalled();
    const accepted = await post(input);
    expect(accepted.status).toBe(202);
    expect(accepted.headers.get("cache-control")).toContain("no-store");
    expect(await accepted.json()).toEqual({ result: "accepted", operationId: "op-0000000000000001" });
    expect(apply).toHaveBeenCalledExactlyOnceWith(input);
  } finally { await server.stop(); }
});

it("accepts a confirmed resume of an interrupted move, all services only, and nothing else alongside it", async () => {
  const apply = vi.fn(async () => ({ result: "accepted", operationId: "op-0000000000000001" }) as const);
  const { server, origin, url } = await serve({ ...readOnlyAdapter, apply });
  try {
    const post = (body: unknown) => fetch(`${url}/apply`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(body) });
    const resume = { confirmed: true, selection: { all: true }, resume: { operationId: "op-0000000000000001", commit: "b".repeat(40), revision: `${at}#12` } } as const;
    for (const response of await Promise.all([
      post({ ...resume, selection: { agents: ["svc_0000000000000001"], console: false } }),
      post({ ...resume, expectedTarget: input.expectedTarget }),
      post({ ...resume, resume: { ...resume.resume, revision: "latest" } }),
      post({ ...resume, resume: { ...resume.resume, path: "/srv/example" } }),
      post({ ...resume, resume: { ...resume.resume, commit: "main" } }),
    ])) expect(response.status).toBe(400);
    expect(apply).not.toHaveBeenCalled();
    expect((await post(resume)).status).toBe(202);
    expect(apply).toHaveBeenCalledExactlyOnceWith(resume);
  } finally { await server.stop(); }
});

it("returns no job for nothing-to-do and maps host refusals safely", async () => {
  const apply = vi.fn<NonNullable<WebHostUpdateAdapter["apply"]>>()
    .mockResolvedValueOnce({ result: "nothing-to-do" })
    .mockResolvedValueOnce({ result: "refused", code: "update_target_changed", message: "Check again." })
    .mockResolvedValueOnce({ result: "refused", code: "update_in_progress", message: "An update is already active." })
    .mockResolvedValueOnce({ result: "refused", code: "console_apply_disabled", message: "Disabled by the host." })
    .mockRejectedValueOnce(new Error("/home/example/private/source"));
  const { server, origin, url } = await serve({ ...readOnlyAdapter, apply });
  try {
    const post = () => fetch(`${url}/apply`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(input) });
    const nothing = await post();
    expect(nothing.status).toBe(200);
    expect(await nothing.json()).toEqual({ result: "nothing-to-do" });
    for (const [statusCode, code] of [[409, "update_target_changed"], [409, "update_in_progress"], [403, "console_apply_disabled"], [503, "update_not_started"]] as const) {
      const response = await post();
      expect(response.status).toBe(statusCode);
      expect(response.headers.get("cache-control")).toContain("no-store");
      const body = await response.text();
      expect(body).toContain(code);
      expect(body).not.toContain("/home/example");
    }
  } finally { await server.stop(); }
});

it("refuses apply without a managed adapter; reads only the latest operation", async () => {
  const operation = { operationId: "op-0000000000000001", result: "succeeded", stage: "restarting-console", updatedAt: at,
    target: { channel: "stable", version: "1.3.0", commit: "b".repeat(40) }, services: [] } as const;
  const read = vi.fn(async () => operation);
  const { server, origin, url } = await serve({ ...readOnlyAdapter, operation: read });
  try {
    const result = await fetch(`${url}/apply`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(input) });
    expect(result.status).toBe(403);
    expect(await result.text()).toContain("console_apply_unsupported");
    expect((await fetch(`${url}/operation`)).status).toBe(403);
    const headers = { "X-Mono-Agent-Web-Origin": origin };
    expect((await fetch(`${url}/operation?operationId=other`, { headers })).status).toBe(400);
    expect(read).not.toHaveBeenCalled();
    const progress = await fetch(`${url}/operation`, { headers });
    expect(progress.headers.get("cache-control")).toContain("no-store");
    expect(await progress.json()).toEqual({ operation });
    expect(read).toHaveBeenCalledTimes(1);
  } finally { await server.stop(); }
});


it("distinguishes a definite pre-admission exception from an uncertain admission and logs original diagnostics redacted", async () => {
  const marker = "fictional-diagnostic-value";
  const logger = { error: vi.fn() };
  const apply = vi.fn<NonNullable<WebHostUpdateAdapter["apply"]>>()
    .mockRejectedValueOnce(new Error(`Permission unavailable: ${marker}`))
    .mockResolvedValueOnce({ result: "uncertain", diagnostic: new Error(`Bootstrap exception: ${marker}`) })
    .mockResolvedValueOnce({ result: "accepted", operationId: "op-0000000000000001", diagnostic: new Error(`Unlock exception: ${marker}`) });
  const { server, origin, url } = await serve({ ...readOnlyAdapter, apply }, { logger, env: { EXAMPLE_TOKEN: marker } });
  try {
    const post = () => fetch(`${url}/apply`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(input) });
    const before = await post();
    expect(before.status).toBe(503);
    expect(await before.json()).toMatchObject({ error: { code: "update_not_started", message: expect.stringContaining("did not start") } });
    const ambiguous = await post();
    expect(ambiguous.status).toBe(503);
    expect(await ambiguous.json()).toMatchObject({ error: { code: "update_admission_unknown" } });
    const accepted = await post();
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toEqual({ result: "accepted", operationId: "op-0000000000000001" });
    const logged = JSON.stringify(logger.error.mock.calls);
    expect(logged).toContain("Permission unavailable");
    expect(logged).toContain("Bootstrap exception");
    expect(logged).toContain("Unlock exception");
    expect(logged).not.toContain(marker);
  } finally { await server.stop(); }
});

it("identifies a readable console reporting an unreadable operation", async () => {
  const operation = vi.fn(async () => "unreadable" as const);
  const { server, origin, url } = await serve({ ...readOnlyAdapter, operation });
  try {
    const response = await fetch(`${url}/operation`, { headers: { "X-Mono-Agent-Web-Origin": origin } });
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toMatchObject({ error: { code: "update_progress_unreadable" } });
  } finally { await server.stop(); }
});
