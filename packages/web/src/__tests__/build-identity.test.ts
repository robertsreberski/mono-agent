import { createServer } from "node:http";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { startTuiAdapter } from "@mono-agent/channel-operator";
import { MAX_INFO_BUILD_BYTES } from "@mono-agent/contracts";
import { expect, it } from "vitest";

import type { WebBootstrap } from "../contracts.js";
import { OperatorClient } from "../operator-client.js";
import { startWebServer } from "../server.js";
import { WebService } from "../service.js";
import { fakeDiscoveredAgent, temporaryRoot } from "./helpers.js";

const startedAt = new Date(performance.timeOrigin).toISOString();
const first = { version: "1.2.3", commit: "a".repeat(40), sourceState: "clean" } as const;
const second = { ...first, commit: "b".repeat(40) };
const responder = { respond: async () => ({ text: "ok" }) };

function discovered(sourceId: string, baseUrl?: string, processStartedAt = startedAt) {
  return { ...(baseUrl === undefined ? {} : { baseUrl }), source: {
    ...fakeDiscoveredAgent().source, sourceId, pid: process.pid, startedAt: processStartedAt,
  } };
}

it("round-trips two same-version builds over real operator HTTP to bootstrap", async () => {
  const root = await temporaryRoot();
  const a = await startTuiAdapter({ port: 0, responder, info: { build: first } });
  const b = await startTuiAdapter({ port: 0, responder, info: { build: second } });
  const fixtures = new Map<string, unknown>([
    ["legacy", undefined],
    ["malformed", { ...first, closureId: "xyz" }],
    ["oversized", { ...first, version: `1.2.3+${"x".repeat(MAX_INFO_BUILD_BYTES)}` }],
    ["future", { ...first, extra: "x".repeat(MAX_INFO_BUILD_BYTES) }],
  ]);
  const mixedVersions = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ schema: 1, pid: process.pid, startedAt, build: fixtures.get(req.url?.split("/")[1] ?? "") }));
  });
  try {
    await new Promise<void>((resolve) => mixedVersions.listen(0, "127.0.0.1", resolve));
    const address = mixedVersions.address();
    if (address === null || typeof address === "string") throw new Error("Missing fixture address");
    const source = (name: string) => discovered(name, `http://127.0.0.1:${address.port}/${name}`);
    expect(await new OperatorClient({ baseUrl: a.baseUrl }).info()).toMatchObject({ build: first });
    const web = await startWebServer({ port: 0, voice: false, stateDir: join(root, "web"), build: first,
      discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [
        discovered("a", a.baseUrl), discovered("b", b.baseUrl), ...Array.from(fixtures.keys(), source), discovered("offline"),
      ] });
    try {
      const response = await fetch(`${web.url}api/v1/bootstrap`);
      expect(response.status).toBe(200);
      const result = await response.json() as WebBootstrap;
      const agents = new Map(result.agents.map((agent) => [agent.sourceId, agent]));
      expect(result.console.build).toEqual(first);
      expect(agents.get("a")?.build).toEqual(first);
      expect(agents.get("b")?.build).toEqual(second);
      expect(agents.get("future")).toMatchObject({ status: "online" });
      expect(agents.get("future")?.build).toEqual(first);
      for (const name of ["legacy", "malformed", "oversized"]) {
        expect(agents.get(name)?.status).toBe("online");
        expect(agents.get(name)).not.toHaveProperty("build");
      }
      expect(agents.get("offline")?.status).toBe("offline");
      expect(agents.get("offline")).not.toHaveProperty("build");
    } finally { await web.stop(); }
  } finally {
    await Promise.all([a.stop(), b.stop(), new Promise<void>((resolve) => mixedVersions.close(() => resolve()))]);
    await rm(root, { recursive: true, force: true });
  }
});

it("does not attribute the previous endpoint's build to a new generation with the same PID", async () => {
  const root = await temporaryRoot();
  const operator = await startTuiAdapter({ port: 0, responder, info: { build: first } });
  let processStartedAt = startedAt;
  try {
    const service = await WebService.create({ voice: false, stateDir: join(root, "web"), discoveryIntervalMs: 0, purgeIntervalMs: 0,
      discoverImpl: async () => [discovered("agent", operator.baseUrl, processStartedAt)] });
    try {
      const previous = (await service.bootstrap()).agents[0]!;
      expect(previous.build).toEqual(first);
      processStartedAt = new Date(Date.parse(startedAt) + 1000).toISOString();
      await service.refreshAgents();
      const current = (await service.bootstrap()).agents[0]!;
      expect(current.generation).not.toEqual(previous.generation);
      expect(current.status).toBe("online");
      expect(current).not.toHaveProperty("build");
    } finally { await service.stop(); }
  } finally {
    await operator.stop();
    await rm(root, { recursive: true, force: true });
  }
});
