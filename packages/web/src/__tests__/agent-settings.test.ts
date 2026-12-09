import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AGENT_SETTINGS_CLAIM, type AgentSettingsSaveInput } from "@mono-agent/channel-operator/client";
import { WebService } from "../service.js";
import { startWebServer } from "../server.js";
import { OperatorClient } from "../operator-client.js";
import { fakeDiscoveredAgent, temporaryRoot } from "./helpers.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
const processIdentity = { pid: process.pid, startedAt: "2030-01-02T12:00:00.000Z" };
const save: AgentSettingsSaveInput = { version: 1, process: processIdentity, receipt: "a".repeat(64), confirmed: true };
const info = (claim: unknown, identity = processIdentity) => Response.json({ schema: 1, ...identity, capabilities: { agentSettings: claim, capabilityActions: { version: 1, preview: true, save: true } } });
const saved = { version: 1, process: processIdentity, kind: "saved", revision: "b".repeat(64), apply: "next-start" };
const discovered = () => { const agent = fakeDiscoveredAgent(); return { ...agent, source: { ...agent.source, ...processIdentity } }; };
it("detects only the complete B1a claim and retains old actions", async () => {
  for (const claim of [undefined, { ...AGENT_SETTINGS_CLAIM, version: 2 }, { version: 1, preview: true, save: true }, AGENT_SETTINGS_CLAIM]) {
    const client = new OperatorClient({ baseUrl: "http://127.0.0.1:1234/gui", fetchImpl: async () => info(claim) });
    const result = await client.info();
    expect(result.supportsCapabilityActions).toBe(true);
    expect(result.agentSettingsVersion).toBe(claim === AGENT_SETTINGS_CLAIM ? 1 : undefined);
  }
});
it("does not forward foreign, malformed or predispatch stale writes; preserves only definitive operator refusals", async () => {
  const root = await temporaryRoot(); roots.push(root);
  let response = () => Response.json({ error: { code: "agent_settings_blocked", message: "fictional private detail" } }, { status: 409 });
  const write = vi.fn(() => response());
  const web = await startWebServer({ port: 0, voice: false, stateDir: join(root, "state"), discoveryIntervalMs: 0, purgeIntervalMs: 0,
    discoverImpl: async () => [discovered()], fetchImpl: async (url) => String(url).endsWith("/info") ? info(AGENT_SETTINGS_CLAIM) : write() });
  try {
    const url = `${web.url}api/v1/agents/agent-one/agent-settings/save`;
    const send = (body: unknown, origin = new URL(web.url).origin) => fetch(url, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    expect((await send(save, "https://foreign.invalid")).status).toBe(403);
    expect((await send({ ...save, restart: false })).status).toBe(400);
    expect((await send({ ...save, receipt: "a".repeat(33000) })).status).toBe(413);
    expect((await send({ ...save, process: { ...processIdentity, pid: processIdentity.pid + 1 } })).status).toBe(409);
    expect(write).not.toHaveBeenCalled();
    const refusal = await send(save);
    expect(refusal.status).toBe(409);
    expect(refusal.headers.get("cache-control")).toContain("no-store");
    expect(await refusal.text()).not.toContain("fictional private detail");
    response = () => { throw new Error("fixture connection lost"); };
    const uncertain = await send(save);
    expect(uncertain.status).toBe(502);
    expect(await uncertain.json()).toMatchObject({ error: { code: "agent_settings_outcome_unknown" } });
    expect(write).toHaveBeenCalledTimes(2);
  } finally { await web.stop(); }
});
it.each([[false, false], [true, false], [false, true], [true, true]] as const)("same-PID refresh (new start=%s) fences an in-flight save (refusal=%s)", async (changed, refused) => {
  const root = await temporaryRoot(); roots.push(root);
  let agent = discovered();
  let release: ((response: Response) => void) | undefined;
  const service = await WebService.create({ stateDir: join(root, "state"), discoveryIntervalMs: 0, purgeIntervalMs: 0,
    discoverImpl: async () => [agent], fetchImpl: async (url) => String(url).endsWith("/info") ? info(AGENT_SETTINGS_CLAIM, { pid: processIdentity.pid, startedAt: agent.source.startedAt }) : new Promise((resolve) => { release = resolve; }) });
  try {
    const work = service.agentSettings("agent-one", "save", save);
    const checked = changed ? expect(work).rejects.toMatchObject({ code: "agent_settings_outcome_unknown" }) : refused ? expect(work).rejects.toMatchObject({ code: "agent_settings_blocked" }) : expect(work).resolves.toEqual(saved);
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    if (changed) agent = { ...agent, source: { ...agent.source, startedAt: "2030-01-02T13:00:00.000Z" } };
    await service.refreshAgents();
    release!(refused ? Response.json({ error: { code: "agent_settings_blocked" } }, { status: 409 }) : Response.json(saved));
    await checked;
  } finally { await service.stop(); }
});
it("types each agent-settings operation with its own input", () => {
  const client = new OperatorClient({ baseUrl: "http://127.0.0.1:1234/gui", fetchImpl: async () => Response.json({}) });
  const preview = { version: 1 as const, process: processIdentity, revision: "a".repeat(64), intent: { kind: "undo" as const } };
  const calls = [
    // @ts-expect-error A save must carry the reviewed save packet, not a preview request.
    () => client.agentSettings("save", preview),
    // @ts-expect-error A preview must carry a preview request.
    () => client.agentSettings("preview", save),
    // @ts-expect-error Read takes no input.
    () => client.agentSettings("read", save),
    () => client.agentSettings("preview", preview),
  ];
  expect(calls).toHaveLength(4);
});
