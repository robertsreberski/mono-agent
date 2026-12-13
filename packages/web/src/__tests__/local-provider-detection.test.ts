import { EventEmitter } from "node:events";
import { join } from "node:path";
import { rm } from "node:fs/promises";
import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { SETTINGS_V2_FIELDS, SETTINGS_V2_FIELD_IDS } from "@mono-agent/channel-operator/client";
import { detectLocalProvider } from "../local-provider-detection.js";
import { startWebServer } from "../server.js";
import { fakeDiscoveredAgent, temporaryRoot } from "./helpers.js";

const get = vi.hoisted(() => vi.fn());
vi.mock("node:http", async (original) => ({ ...await original<typeof import("node:http")>(), get }));
afterEach(() => get.mockReset());

function reply(body: string, statusCode = 200) {
  get.mockImplementationOnce((_options, onResponse) => {
    const response = Object.assign(Readable.from([Buffer.from(body)]), { statusCode, headers: { location: "https://example.invalid/" } });
    onResponse(response);
    return new EventEmitter();
  });
}
function fail(code: string) {
  get.mockImplementationOnce(() => {
    const request = new EventEmitter();
    queueMicrotask(() => request.emit("error", { code }));
    return request;
  });
}

it("uses two fixed direct sockets with deadlines, coalesces in flight and never follows redirects", async () => {
  reply("{}", 302);
  reply('{"data":[{"id":"fictional model"}]}');
  expect(await Promise.all([detectLocalProvider("ollama"), detectLocalProvider("lmstudio"), detectLocalProvider("lmstudio")]))
    .toEqual(["unavailable", "detected", "detected"]);
  const direct = { hostname: "127.0.0.1", agent: false, maxHeaderSize: 8192, signal: expect.any(AbortSignal) };
  expect(get.mock.calls.map(([options]) => options)).toEqual([
    { ...direct, port: 11434, path: "/api/tags" }, { ...direct, port: 1234, path: "/v1/models" },
  ]);
  for (const body of ["bad JSON", '{"models":[{}]}', ' '.repeat(262145) + '{"models":[]}']) {
    reply(body);
    expect(await detectLocalProvider("ollama")).toBe("unavailable");
  }
  fail("ABORT_ERR"); fail("ECONNREFUSED");
  expect(await Promise.all([detectLocalProvider("ollama"), detectLocalProvider("lmstudio")])).toEqual(["no-response", "no-response"]);
});

it("round-trips only statuses through the exact-origin console, skipping saved rows and rejecting unknown agents", async () => {
  const root = await temporaryRoot();
  const identity = { pid: process.pid, startedAt: "2030-01-02T12:00:00.000Z" };
  const revision = "f".repeat(64);
  const agent = fakeDiscoveredAgent();
  let configured = false;
  const web = await startWebServer({ port: 0, voice: false, stateDir: join(root, "state"), discoveryIntervalMs: 0, purgeIntervalMs: 0,
    discoverImpl: async () => [{ ...agent, source: { ...agent.source, ...identity } }],
    fetchImpl: async (target) => String(target).endsWith("/info")
      ? Response.json({ schema: 1, ...identity, capabilities: { agentSettingsV2: { version: 2, groups: ["providers"] } } })
      : Response.json({ version: 2, process: identity, revision, group: "providers", undo: "requires-v2-review",
        fields: SETTINGS_V2_FIELD_IDS.filter((id) => SETTINGS_V2_FIELDS[id][0] === "providers").map((id) => ({ id,
          saved: id === "providers" && configured ? { state: "value", value: [{ handle: "e".repeat(64), cells: { id: "ollama", enabled: false } }] } : { state: "unset" } })),
        peers: [], knownTools: [], callableTools: [], toolEvidence: "policy", mcpServers: [] }) });
  try {
    const url = `${web.url}api/v1/agents/agent-one/agent-settings/local-providers`;
    const headers = { Origin: new URL(web.url).origin, Authorization: "fictional" };
    expect((await fetch(url, { headers: { Origin: "https://foreign.invalid" } })).status).toBe(403);
    expect((await fetch(`${url}?url=https://example.invalid`, { headers })).status).toBe(400);
    expect((await fetch(url.replace("agent-one", "unknown"), { headers })).status).toBe(404);
    expect(get).not.toHaveBeenCalled();
    reply('{"models":[{"name":"fictional model"}]}'); reply('{"data":[]}');
    const response = await fetch(url, { headers });
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual({ process: identity, revision, ollama: "detected", lmstudio: "empty" });
    configured = true;
    fail("ECONNREFUSED");
    expect(await (await fetch(url, { headers })).json()).toMatchObject({ ollama: "configured", lmstudio: "no-response" });
    expect(get).toHaveBeenCalledTimes(3);
  } finally { await web.stop(); await rm(root, { recursive: true, force: true }); }
});
