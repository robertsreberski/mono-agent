import { describe, expect, it, vi } from "vitest";
import { parseBrowserReadiness, startTuiAdapter } from "../index.js";

const report = { version: 1, cli: { state: "compatible", version: "0.33.1" },
  policy: { browser: true, commands: true, status: false, handoff: true },
  sandbox: { state: "native", sharedLoopback: true, isolatedNetwork: true } } as const;
const responder = { respond: async () => ({ text: "unused" }) };

describe("browser prerequisites over native operator", () => {
  it("requires exact current instance, no browser origin, empty JSON and no query", async () => {
    const check = vi.fn(async () => report);
    const adapter = await startTuiAdapter({ port: 0, responder, browserReadiness: { sourceId: "example", check } });
    try {
      const info = await (await fetch(adapter.infoUrl)).json() as { capabilities: { browserReadiness: { instance: string } } };
      expect(info.capabilities.browserReadiness).toMatchObject({ version: 1, sourceId: "example" });
      const headers = { "X-Mono-Browser-Instance": info.capabilities.browserReadiness.instance, "Content-Type": "application/json" };
      const post = (body: string, extra: Record<string, string> = {}, query = "") => fetch(`${adapter.baseUrl}/v1/browser/check${query}`, {
        method: "POST", headers: { ...headers, ...extra }, body,
      });
      expect((await post("{}", { Origin: adapter.baseUrl })).status).toBe(403);
      expect((await post("{}", { "X-Mono-Browser-Instance": "stale" })).status).toBe(403);
      expect((await post("{}", { "Content-Type": "text/plain" })).status).toBe(400);
      expect((await post("{}", {}, "?command=other")).status).toBe(400);
      for (const body of ["", "[]", '{"command":"other"}', " ".repeat(33) + "{}", "not json"]) expect((await post(body)).status).toBe(400);
      expect(check).not.toHaveBeenCalled();
      const good = await post("{}");
      expect(good.headers.get("cache-control")).toContain("no-store");
      expect(await good.json()).toEqual({ ...report, process: { pid: process.pid, startedAt: new Date(performance.timeOrigin).toISOString() } });
      check.mockImplementationOnce(async () => { throw new Error("private"); });
      const failure = await post("{}");
      expect(failure.status).toBe(503);
      expect(await failure.text()).not.toContain("private");
    } finally { await adapter.stop(); }
  });

  it("refuses hidden diagnostics, inconsistent states and unsupported versions", () => {
    const process = { pid: 1, startedAt: "2030-01-01T00:00:00.000Z" };
    for (const patch of [{ version: 2 }, { cli: { ...report.cli, path: "private" } }, { cli: { state: "compatible", version: "0.31.0" } },
      { cli: { state: "compatible", version: "private" } }, { policy: { ...report.policy, browser: false } }, { sandbox: { ...report.sandbox, state: "unavailable" } }]) {
      expect(() => parseBrowserReadiness({ process, ...report, ...patch })).toThrow();
    }
  });
});
