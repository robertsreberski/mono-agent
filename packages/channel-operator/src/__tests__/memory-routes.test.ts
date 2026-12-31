import { request } from "node:http";

import { afterEach, describe, expect, it, vi } from "vitest";

import { startTuiAdapter, type TuiAdapterOptions } from "../index.js";

const stops: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(stops.splice(0).map((stop) => stop())); });

async function start(memory?: TuiAdapterOptions["memory"]): Promise<string> {
  const adapter = await startTuiAdapter({
    host: "127.0.0.1", port: 0, basePath: "/test-operator",
    responder: { respond: async () => ({ text: "unused" }) },
    ...(memory === undefined ? {} : { memory }),
  });
  stops.push(adapter.stop);
  return `${adapter.baseUrl}/v1/memory`;
}

function recall(url: string, input: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${url}/recall`, { method: "POST", headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(input) });
}

describe("read-only operator memory", () => {
  it("serves both keyless reads through the configured base path", async () => {
    const service = { recall: vi.fn(async () => "Fictional memory"), context: () => "Fictional profile" };
    const url = await start(service);
    const result = await recall(url, { query: "  launch color ", limit: 50 });
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toContain("no-store");
    expect(await result.json()).toEqual({ text: "Fictional memory" });
    expect(service.recall.mock.calls).toEqual([[{ query: "launch color", limit: 50 }]]);
    const profile = await fetch(`${url}/context`);
    expect(profile.headers.get("cache-control")).toContain("no-store");
    expect(await profile.json()).toEqual({ text: "Fictional profile" });
  });

  it("reports when memory is not configured without caching the result", async () => {
    const url = await start();
    for (const response of [await recall(url, { query: "color" }), await fetch(`${url}/context`)]) {
      expect(response.status).toBe(501);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(await response.json()).toEqual({ error: "memory_unavailable" });
    }
  });

  it("rejects all Origin headers, including the operator's own origin and an empty value", async () => {
    const service = { recall: vi.fn(async () => ""), context: vi.fn(() => "") };
    const url = await start(service);
    for (const origin of ["", "null", new URL(url).origin, "https://browser.example"]) {
      const headers = { origin };
      expect((await recall(url, { query: "color" }, headers)).status).toBe(403);
      const context = await fetch(`${url}/context`, { headers });
      expect(context.status).toBe(403);
      expect(context.headers.get("cache-control")).toContain("no-store");
    }
    expect(service.recall).not.toHaveBeenCalled();
    expect(service.context).not.toHaveBeenCalled();
  });

  it("refuses a non-loopback Host header for either route, even on a loopback connection", async () => {
    const service = { recall: vi.fn(async () => ""), context: vi.fn(() => "") };
    const url = await start(service);
    // Fetch replaces this header with the URL authority; use the raw HTTP client.
    const send = (path: "recall" | "context") => new Promise<number | undefined>((resolve, reject) => {
      const req = request(`${url}/${path}`, {
        method: path === "recall" ? "POST" : "GET", headers: { host: "workspace.example" },
      }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      });
      req.on("error", reject);
      req.end();
    });
    expect(await send("recall")).toBe(403);
    expect(await send("context")).toBe(403);
    expect(service.recall).not.toHaveBeenCalled();
    expect(service.context).not.toHaveBeenCalled();
  });

  it("bounds the JSON body, UTF-8 query and limit and refuses other recall modes", async () => {
    const service = { recall: vi.fn(async () => ""), context: () => "" };
    const url = await start(service);
    for (const input of [{ query: " " }, { query: 32 }, [{ query: "color" }], { query: "🐈".repeat(513) },
      { query: "color", limit: 0 }, { query: "color", limit: 51 }, { query: "color", limit: 2.5 },
      { query: "color", limit: "1" }, { query: "color", useOriginalQuery: true }]) {
      expect((await recall(url, input)).status).toBe(400);
    }
    const oversized = await recall(url, { query: "a".repeat(16 * 1024) });
    expect(oversized.status).toBe(413);
    expect(oversized.headers.get("cache-control")).toContain("no-store");
    expect(service.recall).not.toHaveBeenCalled();
    expect((await recall(url, { query: "🐈".repeat(512), limit: 1 })).status).toBe(200);
  });

  it("returns a safe error instead of echoing a private backend failure", async () => {
    const url = await start({ recall: async () => { throw new Error("private fixture"); }, context: () => "" });
    const response = await recall(url, { query: "color" });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "memory_recall_unavailable" });
  });
});
