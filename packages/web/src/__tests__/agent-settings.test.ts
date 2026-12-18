import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AGENT_SETTINGS_CLAIM, type AgentSettingsSaveInput } from "@mono-agent/channel-operator/client";
import { WebService } from "../service.js";
import { startWebServer } from "../server.js";
import { OperatorClient } from "../operator-client.js";
import { fakeDiscoveredAgent, temporaryRoot } from "./helpers.js";

const roots: string[] = [];
const noOptions = { folders: false, helpers: false, subagents: false };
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

it("retains a lost compound response across Console reopen without discovery and does not dispatch a competing restart", async () => {
  const root = await temporaryRoot(); roots.push(root);
  const stateDir = join(root, "managed-state");
  let retained: import("../managed-settings.js").ManagedSettingsStatus | null = null;
  let online = true;
  const write = vi.fn(async () => { throw new Error("fixture lost acknowledgement"); });
  const bare = vi.fn(async () => Response.json({}));
  const dates = { savedAt: new Date().toISOString(), waitingUntil: new Date(Date.now() + 120_000).toISOString() };
  const controller: import("../managed-settings.js").WebManagedSettingsController = {
    eligibility: async () => ({ available: true }),
    prepareSave: async (_source, id) => {
      retained = { id, save: { kind: "committed", savedAt: dates.savedAt, changeCount: 1 }, restart: "unknown", reconnect: "waiting",
        waitingUntil: dates.waitingUntil, recovery: { status: "unavailable", reason: "down_unverified" } };
      return { available: true };
    },
    abandonSave: async () => undefined, status: async () => retained,
    previewRestore: async () => ({ status: "unavailable", reason: "down_unverified" }), restore: async () => ({ status: "unavailable", reason: "down_unverified" }),
  };
  const open = () => startWebServer({ port: 0, voice: false, stateDir, discoveryIntervalMs: 0, purgeIntervalMs: 0,
    managedSettings: controller, discoverImpl: async () => online ? [discovered()] : [],
    fetchImpl: async (target, init) => {
      const address = String(target);
      if (address.endsWith("/info")) return info(AGENT_SETTINGS_CLAIM);
      if (address.endsWith("/save-and-restart")) return init?.method === "POST" ? await write() : Response.json({ version: 1, saveAndRestart: true });
      if (address.endsWith("/restart")) return await bare();
      return new Response(null, { status: 404 });
    },
  });
  let web = await open();
  const agentId = discovered().source.sourceId;
  const base = () => `${web.url}api/v1/agents/${encodeURIComponent(agentId)}`;
  const headers = () => ({ "X-Mono-Agent-Web-Origin": new URL(web.url).origin, "Content-Type": "application/json" });
  try {
    const request = { ...save, revision: "a".repeat(64), expiresAt: new Date(Date.now() + 60_000).toISOString() };
    expect((await fetch(`${base()}/agent-settings/save-and-restart`, { method: "POST", headers: { ...headers(), origin: "https://foreign.invalid" }, body: JSON.stringify(request) })).status).toBe(403);
    expect(write).not.toHaveBeenCalled();
    const response = await fetch(`${base()}/agent-settings/save-and-restart`, { method: "POST", headers: headers(), body: JSON.stringify(request) });
    expect(response.status).toBe(200);
    const operation = await response.json() as { id: string };
    expect(operation).toMatchObject({ save: { kind: "committed" }, restart: "unknown", reconnect: "waiting" });
    expect((await fetch(`${base()}/restart`, { method: "POST", headers: headers(), body: "{}" })).status).toBe(409);
    expect(bare).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledOnce();
    await web.stop();
    online = false;
    web = await open();
    expect(await (await fetch(`${base()}/agent-settings/operations/${operation.id}`, { headers: headers() })).json()).toEqual(operation);
    if (retained === null) throw new Error("Expected the fixture operation to be retained");
    const stopped: import("../managed-settings.js").ManagedSettingsStatus = {
      ...(retained as import("../managed-settings.js").ManagedSettingsStatus), reconnect: "not_confirmed",
      recovery: { status: "unavailable", reason: "owner_restore_only" },
    };
    retained = stopped;
    expect(await (await fetch(`${base()}/agent-settings/operations/${operation.id}`, { headers: headers() })).json()).toEqual(stopped);
    expect(write).toHaveBeenCalledOnce();
    expect(bare).not.toHaveBeenCalled();
  } finally { await web.stop(); }
});

it("negotiates just supported v2 groups without extending the v1 claim", async () => {
  const clients = [
    { claim: { version: 2, groups: ["tools", "providers", "web", "fictional-future"] }, groups: ["tools", "web", "providers"] },
    { claim: { version: 2, groups: ["sandbox", "sandbox"] }, groups: undefined },
    { claim: { version: 3, groups: ["sandbox"] }, groups: undefined },
  ];
  for (const { claim, groups } of clients) {
    const client = new OperatorClient({ baseUrl: "http://127.0.0.1:1234/gui", fetchImpl: async () => Response.json({ schema: 1, ...processIdentity, capabilities: { agentSettingsV2: claim } }) });
    expect((await client.info()).agentSettingsV2Groups).toEqual(groups);
    expect((await client.info()).agentSettingsVersion).toBeUndefined();
  }
});

it("routes literal v2 paths before the legacy catch-all and refuses origin, scope, and budget violations before forwarding", async () => {
  const root = await temporaryRoot(); roots.push(root);
  const { SETTINGS_V2_FIELDS, SETTINGS_V2_FIELD_IDS } = await import("@mono-agent/channel-operator/client");
  const revision = "f".repeat(64);
  const forward = vi.fn(async (url: string) => {
    const group = ["sandbox", "web", "providers"].find((item) => url.endsWith(`/${item}`));
    return group === undefined ? Response.json({ version: 2, kind: "no-op", process: processIdentity, revision, intent: "edit", changes: [], basicChanges: [], warnings: [], basicIssues: [], effects: [], issues: [] })
      : Response.json({ version: 2, process: processIdentity, revision, group, undo: "requires-v2-review",
        fields: SETTINGS_V2_FIELD_IDS.filter((id) => SETTINGS_V2_FIELDS[id][0] === group).map((id) => ({ id, saved: { state: "unset" } })),
        ...(group === "sandbox" ? { sandbox: { configured: "omitted", effective: "off", network: "all", fallback: "fail-closed", retainedJobs: 0 } } : {}),
        peers: [], knownTools: ["Read"], callableTools: ["Read"], toolEvidence: "policy", mcpServers: [] });
  });
  const web = await startWebServer({ port: 0, voice: false, stateDir: join(root, "state"), discoveryIntervalMs: 0, purgeIntervalMs: 0,
    discoverImpl: async () => [discovered()], fetchImpl: async (url) => String(url).endsWith("/info")
      ? Response.json({ schema: 1, ...processIdentity, capabilities: { agentSettings: AGENT_SETTINGS_CLAIM, agentSettingsV2: { version: 2, groups: ["sandbox", "web", "providers"] } } })
      : forward(String(url)) });
  try {
    const origin = new URL(web.url).origin, base = `${web.url}api/v1/agents/agent-one/agent-settings`;
    const get = (path: string, originValue = origin) => fetch(`${base}${path}`, { headers: { Origin: originValue } });
    const post = (body: string, path = "/v2/preview") => fetch(`${base}${path}`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body });
    expect((await get("/v2/sandbox", "https://example.com")).status).toBe(403);
    expect((await get("/v2/sandbox?version=2")).status).toBe(400);
    expect((await get("/v2/tools")).status).toBe(501);
    const header = { version: 2, process: processIdentity, revision };
    const edit = (field: string, value: unknown) => JSON.stringify({ ...header, intent: { kind: "edit", basic: [], edits: [{ kind: "set", field, value }] } });
    const tooBig = await post(edit("sandbox.mode", "x".repeat(65_536)));
    expect(tooBig.status).toBe(413);
    expect(await tooBig.json()).toMatchObject({ error: { code: "agent_settings_request_too_large" } });
    expect((await post(edit("sandbox.readableRoots", Array(33).fill("Grove")))).status).toBe(413);
    expect((await post(edit("subagents.enabled", true))).status).toBe(400);
    expect((await fetch(`${base}/v2/preview`, {
      method: "POST", headers: { Origin: origin, "Content-Type": "application/json", "X-Mono-Agent-Settings-Subagents": "2" },
      body: edit("subagents.enabled", true),
    })).status).toBe(501);
    expect((await post(edit("sandbox.mode", "off"), "/preview")).status).toBe(400);
    expect((await post(`{"version":2,${edit("sandbox.mode", "off").slice(1)}`)).status).toBe(400);
    for (const path of ["/v2/web", "/v2/providers"]) {
      expect((await get(path, "https://example.com")).status).toBe(403);
      expect((await get(`${path}?secret=fictional`)).status).toBe(400);
    }
    const secretUrl = await post(edit("tools.web.search.searxng.endpoint", "http://127.0.0.1:8080?key=fictional-marker"));
    expect(secretUrl.status).toBe(400);
    expect(await secretUrl.text()).not.toContain("fictional-marker");
    expect(forward).not.toHaveBeenCalled();
    for (const group of ["web", "providers"]) {
      const response = await get(`/v2/${group}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(await response.json()).toMatchObject({ version: 2, group });
    }
    expect((await post(edit("tools.web.search.backend", ["parallel", "ollama"]))).status).toBe(200);
    const definitions = { ...header, intent: { kind: "edit", basic: [], edits: [{ kind: "rows", field: "providers", rows: [{ cells: { id: "grove", type: "lmstudio" } }] }] } };
    expect((await post(JSON.stringify(definitions))).status).toBe(200);
    const snapshot = await get("/v2/sandbox");
    expect(snapshot.status).toBe(200);
    expect(snapshot.headers.get("cache-control")).toContain("no-store");
    expect(await snapshot.json()).toMatchObject({ version: 2, group: "sandbox", undo: "requires-v2-review" });
    expect((await post(edit("sandbox.mode", "off"))).status).toBe(200);
    expect(forward.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(expect.arrayContaining([
      expect.stringMatching(/\/v2\/agent-settings\/sandbox$/u), expect.stringMatching(/\/v2\/agent-settings\/web$/u), expect.stringMatching(/\/v2\/agent-settings\/providers$/u), expect.stringMatching(/\/v2\/agent-settings\/preview$/u),
    ]));
  } finally { await web.stop(); }
});


it("does not reserve a managed v2 restart when only the v1 restart probe succeeds", async () => {
  const root = await temporaryRoot(); roots.push(root);
  const prepareSave = vi.fn(async () => ({ available: true as const }));
  const probe = vi.fn();
  const controller: import("../managed-settings.js").WebManagedSettingsController = {
    eligibility: async () => ({ available: true }), prepareSave,
    abandonSave: async () => undefined, status: async () => null,
    previewRestore: async () => ({ status: "unavailable", reason: "down_unverified" }), restore: async () => ({ status: "unavailable", reason: "down_unverified" }),
  };
  const web = await startWebServer({ port: 0, voice: false, stateDir: join(root, "state"), discoveryIntervalMs: 0, purgeIntervalMs: 0, managedSettings: controller,
    discoverImpl: async () => [discovered()], fetchImpl: async (target) => {
      const address = String(target);
      if (address.endsWith("/info")) return Response.json({ schema: 1, ...processIdentity, capabilities: { agentSettings: AGENT_SETTINGS_CLAIM, agentSettingsV2: { version: 2, groups: ["tools"] } } });
      probe(new URL(address).pathname);
      return address.endsWith("/v1/agent-settings/save-and-restart") ? Response.json({ version: 1, saveAndRestart: true }) : new Response(null, { status: 501 });
    } });
  try {
    const base = `${web.url}api/v1/agents/agent-one/agent-settings`;
    const headers = { Origin: new URL(web.url).origin, "Content-Type": "application/json" };
    const eligible = await fetch(`${base}/eligibility`, { headers });
    expect(await eligible.json()).toMatchObject({ available: false, reason: "protocol_unavailable" });
    const request = { ...save, version: 2, revision: "a".repeat(64), expiresAt: new Date(Date.now() + 60_000).toISOString() };
    expect((await fetch(`${base}/v2/save-and-restart`, { method: "POST", headers, body: JSON.stringify(request) })).status).toBe(409);
    expect(prepareSave).not.toHaveBeenCalled();
    expect(probe.mock.calls).toEqual([[expect.stringMatching(/\/v2\/agent-settings\/save-and-restart$/u)], [expect.stringMatching(/\/v2\/agent-settings\/save-and-restart$/u)]]);
  } finally { await web.stop(); }
});


it("strips group negotiation for B2 agents and refuses token-only save before forwarding", async () => {
  const root = await temporaryRoot(); roots.push(root);
  const forward = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ version: 2, kind: "no-op", process: processIdentity,
    revision: "f".repeat(64), intent: "edit", changes: [], basicChanges: [], warnings: [], basicIssues: [], effects: [], issues: [] }));
  const web = await startWebServer({ port: 0, voice: false, stateDir: join(root, "state"), discoveryIntervalMs: 0, purgeIntervalMs: 0,
    discoverImpl: async () => [discovered()], fetchImpl: async (target, init) => String(target).endsWith("/info")
      ? Response.json({ schema: 1, ...processIdentity, capabilities: { agentSettings: AGENT_SETTINGS_CLAIM, agentSettingsV2: { version: 2, groups: ["tools"] }, credentialSetup: { version: 1, save: true } } })
      : forward(String(target), init) });
  try {
    const base = `${web.url}api/v1/agents/agent-one`;
    const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: { Origin: new URL(web.url).origin, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    expect((await post("/credentials/save", { card: "telegram", process: processIdentity, fence: "12345678-1234-4234-8234-123456789012", mode: "tokens-only", confirmed: true, fields: { bot: "fictional-value" } })).status).toBe(409);
    expect(forward).not.toHaveBeenCalled();
    expect((await post("/agent-settings/v2/preview", { version: 2, process: processIdentity, revision: "f".repeat(64), groups: ["telegram"], intent: { kind: "edit", basic: [], edits: [] } })).status).toBe(200);
    const [url, init] = forward.mock.calls[0]!;
    expect(url).toMatch(/\/v2\/agent-settings\/preview$/u);
    expect(JSON.parse(String(init?.body))).not.toHaveProperty("groups");
  } finally { await web.stop(); }
});

it("negotiates the watchdog extension at both Web hops, while legacy browser reads and recovery still work", async () => {
  const { registerAgentSettingsRoutes } = await import("../agent-settings-routes.js");
  const { SETTINGS_V2_TELEGRAM_WATCHDOG_HEADER: header, SETTINGS_V2_FIELD_IDS, SETTINGS_V2_FIELDS } = await import("@mono-agent/channel-operator/client");
  const common = { process: processIdentity, version: 2, revision: "a".repeat(64) };
  const snapshot = { ...common, group: "telegram", loadedTelegramPollWatchdogMs: 0, undo: "missing", knownTools: [], callableTools: [], peers: [], mcpServers: [], toolEvidence: "policy",
    fields: SETTINGS_V2_FIELD_IDS.filter((id) => SETTINGS_V2_FIELDS[id][0] === "telegram").map((id) => ({ id, saved: { state: "unset" } })) };
  const watchdog = { code: "telegram-poll-watchdog-changed", channel: "telegram", pollWatchdog: { beforeMs: 120000, afterMs: 0 } };
  const receipt = "b".repeat(64);
  const preview = { ...common, kind: "ready", intent: "edit", receipt, expiresAt: "2030-01-02T12:05:00.000Z",
    changes: [{ field: "telegram.pollWatchdogMs", before: { state: "unset" }, after: { state: "value", value: 0 } }], basicChanges: [], basicIssues: [], warnings: [], issues: [], effects: [watchdog] };
  const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
    expect(new Headers(init?.headers).get(header)).toBe("1");
    return Response.json(init?.method === "GET" ? snapshot : preview);
  });
  const client = new OperatorClient({ baseUrl: "http://127.0.0.1:1234/gui", fetchImpl });
  const handlers = new Map<string, Function[]>();
  const app = { get: (path: string, ...steps: Function[]) => handlers.set(path, steps),
    post: (path: string, ...steps: Function[]) => handlers.set(path, steps), use: vi.fn() };
  registerAgentSettingsRoutes(app as unknown as import("express").Express, {
    settingsV2: (_source: string, ...call: import("../operator-client.js").SettingsV2Call) => client.settingsV2(...call),
    managedSettingsRestoreReviewV2: async () => ({ status: "ready", version: 2, receipt, effects: [watchdog] }),
  } as unknown as WebService, new Set(), () => undefined);
  async function request(route: string, claim: boolean, post = false) {
    const req = { params: { id: "atlas", group: "telegram", operationId: "12345678-1234-4234-8234-123456789012" }, method: post ? "POST" : "GET",
      body: route === "preview" ? { ...common, intent: { kind: "edit", edits: [{ kind: "set", field: "telegram.pollWatchdogMs", value: 0 }], basic: [] } } : {},
      get: (name: string) => claim && name === header ? "1" : undefined };
    const handlersForRoute = handlers.get(`/api/v1/agents/:id/agent-settings/v2/${route}`)!;
    const [vary, handle] = (post ? handlersForRoute.slice(-3, -1) : handlersForRoute.slice(-2));
    const res = { type: vi.fn().mockReturnThis(), vary: vi.fn(), status: vi.fn().mockReturnThis(), send: vi.fn(), json: vi.fn() };
    const output = new Promise<string>((resolve, reject) => {
      res.send.mockImplementation(resolve);
      res.json.mockImplementation((body) => reject(new Error(`Unexpected settings error: ${JSON.stringify(body)}`)));
      vary!(req, res, () => handle!(req, res));
    });
    expect(res.vary).toHaveBeenCalledWith(header);
    return JSON.parse(await output);
  }
  expect(await request(":group", false)).not.toHaveProperty("loadedTelegramPollWatchdogMs");
  expect(await request(":group", true)).toHaveProperty("loadedTelegramPollWatchdogMs", 0);
  for (const route of ["preview", "operations/:operationId/restore-preview"]) {
    expect(await request(route, false, true)).toMatchObject({ receipt, effects: [] });
    expect(await request(route, true, true)).toMatchObject({ receipt, effects: [watchdog] });
  }
  expect(fetchImpl).toHaveBeenCalledTimes(4);
});

it("advertises Scheduled jobs apart from the groups older consoles read", async () => {
  const root = await temporaryRoot(); roots.push(root);
  const claim = { version: 2, groups: ["telegram", "slack", "webhook", "openai-api", "cron"] };
  const service = await WebService.create({ stateDir: join(root, "state"), discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [discovered()],
    fetchImpl: async () => Response.json({ schema: 1, ...processIdentity, capabilities: { agentSettingsV2: claim } }) });
  try {
    await service.refreshAgents();
    const summary = service.patchAgent("agent-one", { pinned: false });
    expect(summary.agentSettingsV2Groups).toEqual(["telegram", "slack", "webhook", "openai-api"]);
    expect(summary.agentSettingsV2Cron).toBe(true);
  } finally { await service.stop(); }
});

it("negotiates Scheduled jobs at both Web hops; older consoles keep earlier groups and generic Undo", async () => {
  const { registerAgentSettingsRoutes } = await import("../agent-settings-routes.js");
  const { SETTINGS_V2_CRON_HEADER: header } = await import("@mono-agent/channel-operator/client");
  const common = { process: processIdentity, version: 2, revision: "a".repeat(64) };
  const snapshot = { ...common, group: "cron", undo: "missing", knownTools: [], callableTools: [], peers: [], mcpServers: [], toolEvidence: "policy",
    fields: [{ id: "cron.jobs", saved: { state: "unset" } }], cron: { list: "none", rows: [], control: { state: "unknown" }, destinations: "unknown" } };
  const preview = { ...common, kind: "no-op", intent: "undo", changes: [], basicChanges: [], basicIssues: [], warnings: [], issues: [], effects: [] };
  const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
    expect(new Headers(init?.headers).get(header)).toBe("1");
    return Response.json(init?.method === "GET" ? snapshot : preview);
  });
  const client = new OperatorClient({ baseUrl: "http://127.0.0.1:1234/gui", fetchImpl });
  const settingsV2 = vi.fn((_source: string, ...call: import("../operator-client.js").SettingsV2Call) => client.settingsV2(...call));
  const restoreReview = vi.fn(async () => ({ status: "ready", version: 2, receipt: "b".repeat(64), effects: [] }));
  const handlers = new Map<string, Function[]>();
  const app = { get: (path: string, ...steps: Function[]) => handlers.set(path, steps), post: (path: string, ...steps: Function[]) => handlers.set(path, steps), use: vi.fn() };
  const restore = vi.fn(async () => ({ status: "available" }));
  registerAgentSettingsRoutes(app as unknown as import("express").Express, { settingsV2, managedSettingsRestoreReviewV2: restoreReview, managedSettingsRestore: restore } as unknown as WebService, new Set(), () => undefined);
  async function request(route: string, claim: boolean | string, body?: unknown) {
    const req = { params: { id: "atlas", group: "cron", operationId: "12345678-1234-4234-8234-123456789012" }, method: body === undefined ? "GET" : "POST", body,
      get: (name: string) => claim !== false && name === header ? claim === true ? "1" : claim : undefined };
    const steps = handlers.get(`/api/v1/agents/:id/agent-settings/v2/${route}`)!;
    const [vary, handle] = body === undefined ? steps.slice(-2) : steps.slice(-3, -1);
    const res = { type: vi.fn().mockReturnThis(), vary: vi.fn(), status: vi.fn().mockReturnThis(), send: vi.fn(), json: vi.fn() };
    const output = new Promise<unknown>((resolve) => {
      res.send.mockImplementation((text: string) => resolve(JSON.parse(text)));
      res.json.mockImplementation((error: unknown) => resolve(error));
      vary!(req, res, () => handle!(req, res));
    });
    expect(res.vary).toHaveBeenCalledWith(header);
    return await output;
  }
  expect(await request(":group", false)).toEqual({ error: expect.objectContaining({ code: "agent_settings_unsupported" }) });
  expect(settingsV2).not.toHaveBeenCalled();
  expect(await request(":group", true)).toMatchObject({ group: "cron", cron: { list: "none" } });
  const edit = { ...common, groups: ["telegram", "cron"], intent: { kind: "edit", basic: [], edits: [{ kind: "rows", field: "cron.jobs", rows: [] }] } };
  expect(await request("preview", false, edit)).toEqual({ error: expect.objectContaining({ code: "agent_settings_unsupported" }) });
  await request("preview", false, { ...common, groups: ["telegram", "cron"], intent: { kind: "undo" } });
  expect(settingsV2).toHaveBeenLastCalledWith("atlas", "preview", expect.objectContaining({ groups: ["telegram"] }), noOptions);
  await request("preview", true, { ...common, groups: ["telegram", "cron"], intent: { kind: "undo" } });
  expect(settingsV2).toHaveBeenLastCalledWith("atlas", "preview", expect.objectContaining({ groups: ["telegram", "cron"] }), noOptions);
  // The header value is pinned: any other value is an older console's request.
  expect(await request(":group", "2")).toEqual({ error: expect.objectContaining({ code: "agent_settings_unsupported" }) });
  await request("preview", "2", { ...common, groups: ["telegram", "cron"], intent: { kind: "undo" } });
  expect(settingsV2).toHaveBeenLastCalledWith("atlas", "preview", expect.objectContaining({ groups: ["telegram"] }), noOptions);
  await request("operations/:operationId/restore-preview", false, { groups: ["slack", "cron"] });
  expect(restoreReview).toHaveBeenLastCalledWith("atlas", expect.any(String), ["slack"]);
  await request("operations/:operationId/restore-preview", true, { groups: ["slack", "cron"] });
  expect(restoreReview).toHaveBeenLastCalledWith("atlas", expect.any(String), ["slack", "cron"]);
  const confirm = { receipt: `${"1".repeat(13)}.${"c".repeat(64)}`, confirmed: true, groups: ["slack", "cron"] };
  const restoreRoute = "operations/:operationId/restore";
  const steps = handlers.get(`/api/v1/agents/:id/agent-settings/v2/${restoreRoute}`)!;
  for (const claim of [false, true]) {
    const req = { params: { id: "atlas", operationId: "12345678-1234-4234-8234-123456789012" }, method: "POST", body: confirm, get: (name: string) => claim && name === header ? "1" : undefined };
    const res = { type: vi.fn().mockReturnThis(), status: vi.fn().mockReturnThis(), send: vi.fn(), json: vi.fn() };
    await new Promise<void>((resolve) => { res.send.mockImplementation(() => resolve()); res.json.mockImplementation(() => resolve()); steps.at(-2)!(req, res); });
    expect(restore).toHaveBeenLastCalledWith("atlas", expect.any(String), confirm.receipt, 2, claim ? ["slack", "cron"] : ["slack"]);
  }
});
it("keeps an Automations refusal after a v2 save definite, never an unknown outcome", async () => {
  let code = "agent_settings_automations_changed";
  const client = new OperatorClient({ baseUrl: "http://127.0.0.1:1234/gui",
    fetchImpl: async () => Response.json({ error: { code, message: "fictional" } }, { status: 409 }) });
  const input = { version: 2 as const, process: processIdentity, receipt: "a".repeat(64), confirmed: true as const };
  await expect(client.settingsV2("save", input)).rejects.toMatchObject({ code: "agent_settings_automations_changed", status: 409 });
  code = "agent_settings_fictional";
  await expect(client.settingsV2("save", input)).rejects.toMatchObject({ code: "agent_settings_outcome_unknown" });
});

it("advertises Webhook endpoints apart from the groups older consoles read", async () => {
  const root = await temporaryRoot(); roots.push(root);
  const claim = { version: 2, groups: ["telegram", "webhook", "cron", "webhook-endpoints", "trigger-folders"] };
  const service = await WebService.create({ stateDir: join(root, "state"), discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [discovered()],
    fetchImpl: async () => Response.json({ schema: 1, ...processIdentity, capabilities: { agentSettingsV2: claim } }) });
  try {
    await service.refreshAgents();
    const summary = service.patchAgent("agent-one", { pinned: false });
    expect(summary.agentSettingsV2Groups).toEqual(["telegram", "webhook"]);
    expect(summary.agentSettingsV2Cron).toBe(true);
    expect(summary.agentSettingsV2WebhookEndpoints).toBe(true);
  } finally { await service.stop(); }
});

it("negotiates Webhook endpoints at both Web hops; older consoles keep earlier groups and generic Undo", async () => {
  const { registerAgentSettingsRoutes } = await import("../agent-settings-routes.js");
  const { SETTINGS_V2_ENDPOINTS_HEADER: header, SETTINGS_V2_CRON_HEADER: cronHeader } = await import("@mono-agent/channel-operator/client");
  const common = { process: processIdentity, version: 2, revision: "a".repeat(64) };
  const snapshot = { ...common, group: "webhook-endpoints", undo: "missing", knownTools: [], callableTools: [], peers: [], mcpServers: [], toolEvidence: "policy",
    fields: [{ id: "webhook.endpoints", saved: { state: "unset" } }], endpoints: { list: "none", defaultMode: "sync", rows: [{ source: "builtin", name: "default", path: "/webhook/invoke", enabled: true, mode: "sync" }], destinations: "unknown" } };
  const preview = { ...common, kind: "no-op", intent: "undo", changes: [], basicChanges: [], basicIssues: [], warnings: [], issues: [], effects: [] };
  // Hop 2: the operator client always asks for the group.
  const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
    expect(new Headers(init?.headers).get(header)).toBe("1");
    return Response.json(init?.method === "GET" ? snapshot : preview);
  });
  const client = new OperatorClient({ baseUrl: "http://127.0.0.1:1234/gui", fetchImpl });
  const settingsV2 = vi.fn((_source: string, ...call: import("../operator-client.js").SettingsV2Call) => client.settingsV2(...call));
  const restoreReview = vi.fn(async () => ({ status: "ready", version: 2, receipt: "b".repeat(64), effects: [] }));
  const handlers = new Map<string, Function[]>();
  const app = { get: (path: string, ...steps: Function[]) => handlers.set(path, steps), post: (path: string, ...steps: Function[]) => handlers.set(path, steps), use: vi.fn() };
  const restore = vi.fn(async () => ({ status: "available" }));
  registerAgentSettingsRoutes(app as unknown as import("express").Express, { settingsV2, managedSettingsRestoreReviewV2: restoreReview, managedSettingsRestore: restore } as unknown as WebService, new Set(), () => undefined);
  // Hop 1: only a console that sends the header reads or reviews the group; a Cron-only console does not.
  async function request(route: string, claim: boolean | string, body?: unknown) {
    const req = { params: { id: "atlas", group: "webhook-endpoints", operationId: "12345678-1234-4234-8234-123456789012" }, method: body === undefined ? "GET" : "POST", body,
      get: (name: string) => name === cronHeader ? "1" : claim !== false && name === header ? claim === true ? "1" : claim : undefined };
    const steps = handlers.get(`/api/v1/agents/:id/agent-settings/v2/${route}`)!;
    const [vary, handle] = body === undefined ? steps.slice(-2) : steps.slice(-3, -1);
    const res = { type: vi.fn().mockReturnThis(), vary: vi.fn(), status: vi.fn().mockReturnThis(), send: vi.fn(), json: vi.fn() };
    const output = new Promise<unknown>((resolve) => {
      res.send.mockImplementation((text: string) => resolve(JSON.parse(text)));
      res.json.mockImplementation((error: unknown) => resolve(error));
      vary!(req, res, () => handle!(req, res));
    });
    expect(res.vary).toHaveBeenCalledWith(header);
    return await output;
  }
  expect(await request(":group", false)).toEqual({ error: expect.objectContaining({ code: "agent_settings_unsupported" }) });
  expect(settingsV2).not.toHaveBeenCalled();
  expect(await request(":group", true)).toMatchObject({ group: "webhook-endpoints", endpoints: { list: "none" } });
  const edit = { ...common, groups: ["webhook", "webhook-endpoints"], intent: { kind: "edit", basic: [], edits: [{ kind: "rows", field: "webhook.endpoints", rows: [] }] } };
  expect(await request("preview", false, edit)).toEqual({ error: expect.objectContaining({ code: "agent_settings_unsupported" }) });
  await request("preview", false, { ...common, groups: ["webhook", "cron", "webhook-endpoints"], intent: { kind: "undo" } });
  expect(settingsV2).toHaveBeenLastCalledWith("atlas", "preview", expect.objectContaining({ groups: ["webhook", "cron"] }), noOptions);
  await request("preview", true, { ...common, groups: ["webhook", "cron", "webhook-endpoints"], intent: { kind: "undo" } });
  expect(settingsV2).toHaveBeenLastCalledWith("atlas", "preview", expect.objectContaining({ groups: ["webhook", "cron", "webhook-endpoints"] }), noOptions);
  expect(await request(":group", "2")).toEqual({ error: expect.objectContaining({ code: "agent_settings_unsupported" }) });
  await request("operations/:operationId/restore-preview", false, { groups: ["webhook", "webhook-endpoints"] });
  expect(restoreReview).toHaveBeenLastCalledWith("atlas", expect.any(String), ["webhook"]);
  await request("operations/:operationId/restore-preview", true, { groups: ["webhook", "webhook-endpoints"] });
  expect(restoreReview).toHaveBeenLastCalledWith("atlas", expect.any(String), ["webhook", "webhook-endpoints"]);
  const confirm = { receipt: `${"1".repeat(13)}.${"c".repeat(64)}`, confirmed: true, groups: ["webhook", "webhook-endpoints"] };
  const steps = handlers.get("/api/v1/agents/:id/agent-settings/v2/operations/:operationId/restore")!;
  for (const claim of [false, true]) {
    const req = { params: { id: "atlas", operationId: "12345678-1234-4234-8234-123456789012" }, method: "POST", body: confirm, get: (name: string) => claim && name === header ? "1" : undefined };
    const res = { type: vi.fn().mockReturnThis(), status: vi.fn().mockReturnThis(), send: vi.fn(), json: vi.fn() };
    await new Promise<void>((resolve) => { res.send.mockImplementation(() => resolve()); res.json.mockImplementation(() => resolve()); steps.at(-2)!(req, res); });
    expect(restore).toHaveBeenLastCalledWith("atlas", expect.any(String), confirm.receipt, 2, claim ? ["webhook", "webhook-endpoints"] : ["webhook"]);
  }
});

it("forwards folder negotiation at both hops and binds it to compound restore scope", async () => {
  const { registerAgentSettingsRoutes } = await import("../agent-settings-routes.js");
  const { SETTINGS_V2_TRIGGER_FOLDERS_HEADER: header, SETTINGS_V2_CRON_HEADER: cronHeader } = await import("@mono-agent/channel-operator/client");
  const common = { process: processIdentity, version: 2, revision: "a".repeat(64) };
  const snapshot = { ...common, group: "trigger-folders", undo: "missing", knownTools: [], callableTools: [], peers: [], mcpServers: [], toolEvidence: "policy",
    fields: (["cron.dir", "webhook.dir"] as const).map((id) => ({ id, saved: { state: "unset" }, folderBinding: { managed: { source: "default", state: "missing" } } })) };
  const preview = { ...common, kind: "no-op", intent: "undo", changes: [], basicChanges: [], basicIssues: [], warnings: [], issues: [], effects: [] };
  let expectedHeader: string | null = "1";
  const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
    expect(new Headers(init?.headers).get(header)).toBe(expectedHeader);
    return Response.json(init?.method === "GET" ? snapshot : preview);
  });
  const client = new OperatorClient({ baseUrl: "http://127.0.0.1:1234/gui", fetchImpl });
  const settingsV2 = vi.fn((_source: string, ...call: import("../operator-client.js").SettingsV2Call) => client.settingsV2(...call));
  const restoreReview = vi.fn(async () => ({ status: "ready", version: 2, receipt: "b".repeat(64), effects: [] }));
  const handlers = new Map<string, Function[]>();
  const app = { get: (path: string, ...steps: Function[]) => handlers.set(path, steps), post: (path: string, ...steps: Function[]) => handlers.set(path, steps), use: vi.fn() };
  const restore = vi.fn(async () => ({ status: "available" }));
  registerAgentSettingsRoutes(app as unknown as import("express").Express, { settingsV2, managedSettingsRestoreReviewV2: restoreReview, managedSettingsRestore: restore } as unknown as WebService, new Set(), () => undefined);
  // Hop 1: only a console that sends the header reads or reviews the group; a Cron-only console does not.
  async function request(route: string, claim: boolean | string, body?: unknown) {
    const req = { params: { id: "atlas", group: "trigger-folders", operationId: "12345678-1234-4234-8234-123456789012" }, method: body === undefined ? "GET" : "POST", body,
      get: (name: string) => name === cronHeader ? "1" : claim !== false && name === header ? claim === true ? "1" : claim : undefined };
    const steps = handlers.get(`/api/v1/agents/:id/agent-settings/v2/${route}`)!;
    const [vary, handle] = body === undefined ? steps.slice(-2) : steps.slice(-3, -1);
    const res = { type: vi.fn().mockReturnThis(), vary: vi.fn(), status: vi.fn().mockReturnThis(), send: vi.fn(), json: vi.fn() };
    const output = new Promise<unknown>((resolve) => {
      res.send.mockImplementation((text: string) => resolve(JSON.parse(text)));
      res.json.mockImplementation((error: unknown) => resolve(error));
      vary!(req, res, () => handle!(req, res));
    });
    expect(res.vary).toHaveBeenCalledWith(header);
    return await output;
  }
  expect(await request(":group", false)).toEqual({ error: expect.objectContaining({ code: "agent_settings_unsupported" }) });
  expect(settingsV2).not.toHaveBeenCalled();
  expect(await request(":group", true)).toMatchObject({ group: "trigger-folders", fields: [expect.objectContaining({ id: "cron.dir" }), expect.objectContaining({ id: "webhook.dir" })] });
  const edit = { ...common, groups: ["webhook", "trigger-folders"], intent: { kind: "edit", basic: [], edits: [{ kind: "set", field: "webhook.dir", value: "grove" }] } };
  expect(await request("preview", false, edit)).toEqual({ error: expect.objectContaining({ code: "agent_settings_unsupported" }) });
  expectedHeader = null;
  await request("preview", false, { ...common, groups: ["webhook", "cron", "trigger-folders"], intent: { kind: "undo" } });
  expect(settingsV2).toHaveBeenLastCalledWith("atlas", "preview", expect.objectContaining({ groups: ["webhook", "cron"] }), noOptions);
  expectedHeader = "1";
  await request("preview", true, { ...common, groups: ["webhook", "cron", "trigger-folders"], intent: { kind: "undo" } });
  expect(settingsV2).toHaveBeenLastCalledWith("atlas", "preview", expect.objectContaining({ groups: ["webhook", "cron", "trigger-folders"] }), { ...noOptions, folders: true });
  expect(await request(":group", "2")).toEqual({ error: expect.objectContaining({ code: "agent_settings_unsupported" }) });
  await request("operations/:operationId/restore-preview", false, { groups: ["webhook", "trigger-folders"] });
  expect(restoreReview).toHaveBeenLastCalledWith("atlas", expect.any(String), ["webhook"]);
  await request("operations/:operationId/restore-preview", true, { groups: ["webhook", "trigger-folders"] });
  expect(restoreReview).toHaveBeenLastCalledWith("atlas", expect.any(String), ["webhook", "trigger-folders"]);
  const confirm = { receipt: `${"1".repeat(13)}.${"c".repeat(64)}`, confirmed: true, groups: ["webhook", "trigger-folders"] };
  const steps = handlers.get("/api/v1/agents/:id/agent-settings/v2/operations/:operationId/restore")!;
  for (const claim of [false, true]) {
    const req = { params: { id: "atlas", operationId: "12345678-1234-4234-8234-123456789012" }, method: "POST", body: confirm, get: (name: string) => claim && name === header ? "1" : undefined };
    const res = { type: vi.fn().mockReturnThis(), status: vi.fn().mockReturnThis(), send: vi.fn(), json: vi.fn() };
    await new Promise<void>((resolve) => { res.send.mockImplementation(() => resolve()); res.json.mockImplementation(() => resolve()); steps.at(-2)!(req, res); });
    expect(restore).toHaveBeenLastCalledWith("atlas", expect.any(String), confirm.receipt, 2, claim ? ["webhook", "trigger-folders"] : ["webhook"]);
  }
});

it.each([false, true])("discovery_reconnect_rejects_late_reply (failure=%s)", async (failure) => {
  const root = await temporaryRoot(); roots.push(root);
  let agent = discovered();
  let settle!: () => void;
  const service = await WebService.create({ stateDir: join(root, "state"), discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [agent],
    fetchImpl: async (url) => {
      if (!String(url).endsWith("/antigravity-models")) {
        return Response.json({ schema: 1, ...processIdentity, capabilities: { agentSettingsV2: { version: 2, groups: ["delegation", "tools"] } } });
      }
      await new Promise<void>((resolve) => { settle = resolve; });
      if (failure) throw new Error("stale listing");
      return Response.json({ process: processIdentity, version: 2, status: "ok", checkedAt: processIdentity.startedAt, models: [{ id: "sample" }] });
    } });
  try {
    await service.refreshAgents();
    const pending = service.antigravityModelsV2("agent-one", { version: 2, process: processIdentity });
    await vi.waitFor(() => expect(settle).toBeTypeOf("function"));
    agent = { ...agent, baseUrl: "http://127.0.0.1:4891/gui" };
    await service.refreshAgents();
    settle();
    await expect(pending).rejects.toMatchObject({ code: "agent_settings_conflict" });
  } finally { settle?.(); await service.stop(); }
});

it("advertises Helpers apart from the groups older consoles read and fingerprints it", async () => {
  const root = await temporaryRoot(); roots.push(root);
  const claim = { version: 2, groups: ["delegation", "tools", "helpers"] };
  const service = await WebService.create({ stateDir: join(root, "state"), discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [discovered()],
    fetchImpl: async () => Response.json({ schema: 1, ...processIdentity, capabilities: { agentSettingsV2: claim } }) });
  try {
    await service.refreshAgents();
    const summary = service.patchAgent("agent-one", { pinned: false });
    expect(summary.agentSettingsV2Groups).toEqual(["delegation", "tools"]);
    expect(summary.agentSettingsV2Helpers).toBe(true);
  } finally { await service.stop(); }
});

it("negotiates Helpers per browser request at both Web hops and scopes restore", async () => {
  const { registerAgentSettingsRoutes } = await import("../agent-settings-routes.js");
  const { SETTINGS_V2_HELPERS_HEADER: header, SETTINGS_V2_FIELDS, SETTINGS_V2_FIELD_IDS } = await import("@mono-agent/channel-operator/client");
  const common = { process: processIdentity, version: 2, revision: "a".repeat(64) };
  const background = { support: "supported", defaults: { maxActivePerConversation: 4, maxConcurrent: 8 }, caps: { maxActivePerConversation: 8, maxConcurrent: 32 }, loaded: { state: "unknown" } };
  const snapshot = (group: string) => ({ ...common, group, undo: "missing", knownTools: [], callableTools: [], peers: [], mcpServers: [], toolEvidence: "policy",
    fields: SETTINGS_V2_FIELD_IDS.filter((id) => SETTINGS_V2_FIELDS[id][0] === group).map((id) => ({ id, saved: { state: "unset" } })), ...(group === "helpers" ? { background } : {}) });
  const preview = { ...common, kind: "no-op", intent: "undo", changes: [], basicChanges: [], basicIssues: [], warnings: [], issues: [], effects: [] };
  let expectedHeader: string | null = "1";
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    expect(new Headers(init?.headers).get(header)).toBe(expectedHeader);
    return Response.json(init?.method === "GET" ? snapshot(String(input).split("/").at(-1)!) : preview);
  });
  const client = new OperatorClient({ baseUrl: "http://127.0.0.1:1234/gui", fetchImpl });
  const settingsV2 = vi.fn((_source: string, ...call: import("../operator-client.js").SettingsV2Call) => client.settingsV2(...call));
  const restoreReview = vi.fn(async () => ({ status: "ready", version: 2, receipt: "b".repeat(64), effects: [] }));
  const handlers = new Map<string, Function[]>();
  const app = { get: (path: string, ...steps: Function[]) => handlers.set(path, steps), post: (path: string, ...steps: Function[]) => handlers.set(path, steps), use: vi.fn() };
  registerAgentSettingsRoutes(app as unknown as import("express").Express, { settingsV2, managedSettingsRestoreReviewV2: restoreReview, managedSettingsRestore: vi.fn() } as unknown as WebService, new Set(), () => undefined);
  async function request(route: string, group: string, claim: boolean, body?: unknown) {
    const req = { params: { id: "atlas", group, operationId: "12345678-1234-4234-8234-123456789012" }, method: body === undefined ? "GET" : "POST", body,
      get: (name: string) => claim && name === header ? "1" : undefined };
    const steps = handlers.get(`/api/v1/agents/:id/agent-settings/v2/${route}`)!;
    const [vary, handle] = body === undefined ? steps.slice(-2) : steps.slice(-3, -1);
    const res = { type: vi.fn().mockReturnThis(), vary: vi.fn(), status: vi.fn().mockReturnThis(), send: vi.fn(), json: vi.fn() };
    const output = new Promise<unknown>((resolve) => {
      res.send.mockImplementation((text: string) => resolve(JSON.parse(text)));
      res.json.mockImplementation((error: unknown) => resolve(error));
      vary!(req, res, () => handle!(req, res));
    });
    expect(res.vary).toHaveBeenCalledWith(header);
    return await output;
  }
  // A cached earlier bundle never reads Helpers, and its delegation reads go out without the header.
  expect(await request(":group", "helpers", false)).toEqual({ error: expect.objectContaining({ code: "agent_settings_unsupported" }) });
  expectedHeader = null;
  expect(await request(":group", "delegation", false)).toMatchObject({ group: "delegation" });
  expect(settingsV2).toHaveBeenLastCalledWith("atlas", "read", "delegation", noOptions);
  expectedHeader = "1";
  expect(await request(":group", "helpers", true)).toMatchObject({ group: "helpers", background: { support: "supported" } });
  expect(settingsV2).toHaveBeenLastCalledWith("atlas", "read", "helpers", { ...noOptions, helpers: true });
  const edit = { ...common, groups: ["delegation", "helpers"], intent: { kind: "edit", basic: [], edits: [{ kind: "set", field: "processJobs.enabled", value: true }] } };
  expect(await request("preview", "", false, edit)).toEqual({ error: expect.objectContaining({ code: "agent_settings_unsupported" }) });
  expectedHeader = null;
  await request("preview", "", false, { ...common, groups: ["delegation", "helpers"], intent: { kind: "undo" } });
  expect(settingsV2).toHaveBeenLastCalledWith("atlas", "preview", expect.objectContaining({ groups: ["delegation"] }), noOptions);
  expectedHeader = "1";
  await request("preview", "", true, { ...common, groups: ["delegation", "helpers"], intent: { kind: "undo" } });
  expect(settingsV2).toHaveBeenLastCalledWith("atlas", "preview", expect.objectContaining({ groups: ["delegation", "helpers"] }), { ...noOptions, helpers: true });
  await request("operations/:operationId/restore-preview", "", false, { groups: ["delegation", "helpers"] });
  expect(restoreReview).toHaveBeenLastCalledWith("atlas", expect.any(String), ["delegation"]);
  await request("operations/:operationId/restore-preview", "", true, { groups: ["delegation", "helpers"] });
  expect(restoreReview).toHaveBeenLastCalledWith("atlas", expect.any(String), ["delegation", "helpers"]);
});

it("negotiates the subagent grammar per browser request at both Web hops", async () => {
  const { registerAgentSettingsRoutes } = await import("../agent-settings-routes.js");
  const { SETTINGS_V2_SUBAGENTS_HEADER: header, SETTINGS_V2_FIELDS, SETTINGS_V2_FIELD_IDS } = await import("@mono-agent/channel-operator/client");
  const common = { process: processIdentity, version: 2, revision: "a".repeat(64) };
  const preview = { ...common, kind: "no-op", intent: "undo", changes: [], basicChanges: [], basicIssues: [], warnings: [], issues: [], effects: [] };
  let expectedHeader: string | null = "2";
  const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
    expect(new Headers(init?.headers).get(header)).toBe(expectedHeader);
    return Response.json(init?.method === "GET" ? { ...common, group: "delegation", undo: "missing", knownTools: [], callableTools: [], peers: [], mcpServers: [], toolEvidence: "policy",
      fields: SETTINGS_V2_FIELD_IDS.filter((id) => SETTINGS_V2_FIELDS[id][0] === "delegation").map((id) => ({ id, saved: { state: "unset" } })),
      ...(expectedHeader === "2" ? { subagents: 2 } : {}) } : preview);
  });
  const client = new OperatorClient({ baseUrl: "http://127.0.0.1:1234/gui", fetchImpl });
  const settingsV2 = vi.fn((_source: string, ...call: import("../operator-client.js").SettingsV2Call) => client.settingsV2(...call));
  const handlers = new Map<string, Function[]>();
  const app = { get: (path: string, ...steps: Function[]) => handlers.set(path, steps), post: (path: string, ...steps: Function[]) => handlers.set(path, steps), use: vi.fn() };
  registerAgentSettingsRoutes(app as unknown as import("express").Express, { settingsV2, managedSettingsRestoreReviewV2: vi.fn(), managedSettingsRestore: vi.fn() } as unknown as WebService, new Set(), () => undefined);
  async function request(route: string, claim: boolean | "legacy", body?: unknown) {
    const req = { params: { id: "atlas", group: "delegation" }, method: body === undefined ? "GET" : "POST", body, get: (name: string) => claim && name === header ? claim === "legacy" ? "1" : "2" : undefined };
    const steps = handlers.get(`/api/v1/agents/:id/agent-settings/v2/${route}`)!;
    const [vary, handle] = body === undefined ? steps.slice(-2) : steps.slice(-3, -1);
    const res = { type: vi.fn().mockReturnThis(), vary: vi.fn(), status: vi.fn().mockReturnThis(), send: vi.fn(), json: vi.fn() };
    const output = new Promise<unknown>((resolve) => {
      res.send.mockImplementation((text: string) => resolve(JSON.parse(text)));
      res.json.mockImplementation((error: unknown) => resolve(error));
      vary!(req, res, () => handle!(req, res));
    });
    expect(res.vary).toHaveBeenCalledWith(header);
    return await output;
  }
  // An earlier bundle's reads carry no header and get no marker; a current one gets both.
  expectedHeader = null;
  expect(await request(":group", false)).not.toHaveProperty("subagents");
  expect(settingsV2).toHaveBeenLastCalledWith("atlas", "read", "delegation", noOptions);
  expect(await request(":group", "legacy")).not.toHaveProperty("subagents");
  expectedHeader = "2";
  expect(await request(":group", true)).toMatchObject({ group: "delegation", subagents: 2 });
  expect(settingsV2).toHaveBeenLastCalledWith("atlas", "read", "delegation", { ...noOptions, subagents: true });
  await request("preview", true, { ...common, intent: { kind: "undo" } });
  expect(settingsV2).toHaveBeenLastCalledWith("atlas", "preview", expect.objectContaining({ intent: { kind: "undo" } }), { ...noOptions, subagents: true });
});

it("forwards Helpers and subagent negotiation independently through the real server and service", async () => {
  const root = await temporaryRoot(); roots.push(root);
  const { SETTINGS_V2_FIELDS, SETTINGS_V2_FIELD_IDS, SETTINGS_V2_HELPERS_HEADER: header, SETTINGS_V2_SUBAGENTS_HEADER: subagents } =
    await import("@mono-agent/channel-operator/client");
  const revision = "f".repeat(64);
  const background = { support: "supported", defaults: { maxActivePerConversation: 4, maxConcurrent: 8 }, caps: { maxActivePerConversation: 8, maxConcurrent: 32 }, loaded: { state: "unknown" } };
  const bodies: unknown[] = [];
  const offers: (string | null)[] = [];
  let olderOperator = false;
  const forward = vi.fn(async (url: string, _negotiated: string | null, settingsHeaders: Headers) => {
    offers.push(settingsHeaders.get(subagents));
    const group = ["delegation", "helpers"].find((item) => url.endsWith(`/${item}`));
    return group === undefined ? Response.json({ version: 2, kind: "no-op", process: processIdentity, revision, intent: "edit", changes: [], basicChanges: [], warnings: [], basicIssues: [], effects: [], issues: [] })
      : Response.json({ version: 2, process: processIdentity, revision, group, undo: "requires-v2-review",
        fields: SETTINGS_V2_FIELD_IDS.filter((id) => SETTINGS_V2_FIELDS[id][0] === group).map((id) => ({ id, saved: { state: "unset" } })),
        ...(group === "helpers" ? { background } : !olderOperator && settingsHeaders.get(subagents) === "2" ? { subagents: 2 } : {}),
        peers: [], knownTools: ["Read"], callableTools: ["Read"], toolEvidence: "policy", mcpServers: [] });
  });
  const web = await startWebServer({ port: 0, voice: false, stateDir: join(root, "state"), discoveryIntervalMs: 0, purgeIntervalMs: 0,
    discoverImpl: async () => [discovered()], fetchImpl: async (url, init) => String(url).endsWith("/info")
      ? Response.json({ schema: 1, ...processIdentity, capabilities: { agentSettingsV2: { version: 2, groups: ["delegation", "tools", "helpers"] } } })
      : (init?.body === undefined ? undefined : bodies.push(JSON.parse(String(init.body))), forward(String(url), new Headers(init?.headers).get(header), new Headers(init?.headers))) });
  try {
    const origin = new URL(web.url).origin, base = `${web.url}api/v1/agents/agent-one/agent-settings/v2`;
    const get = (group: string, negotiated: boolean, extra: Record<string, string> = {}) => fetch(`${base}/${group}`, { headers: { Origin: origin, ...extra, ...(negotiated ? { [header]: "1" } : {}) } });
    const post = (body: unknown, negotiated: boolean, extra: Record<string, string> = {}) => fetch(`${base}/preview`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", ...extra, ...(negotiated ? { [header]: "1" } : {}) }, body: JSON.stringify(body) });
    const hidden = await get("helpers", false);
    expect(hidden.status).toBe(501);
    expect(hidden.headers.get("vary")).toContain(header);
    expect(forward).not.toHaveBeenCalled();
    const read = await get("helpers", true);
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ group: "helpers", background: { support: "supported", loaded: { state: "unknown" } } });
    expect(forward).toHaveBeenLastCalledWith(expect.stringMatching(/\/helpers$/u), "1", expect.any(Headers));
    expect((await get("delegation", false)).status).toBe(200);
    expect(forward).toHaveBeenLastCalledWith(expect.stringMatching(/\/delegation$/u), null, expect.any(Headers));
    const edit = { version: 2, process: processIdentity, revision, intent: { kind: "edit", basic: [], edits: [{ kind: "set", field: "processJobs.enabled", value: true }] } };
    const calls = forward.mock.calls.length;
    expect((await post(edit, false)).status).toBe(501);
    expect(forward.mock.calls.length).toBe(calls);
    expect((await post({ ...edit, groups: ["delegation", "helpers", "telegram"] }, true)).status).toBe(200);
    expect(forward).toHaveBeenLastCalledWith(expect.stringMatching(/\/preview$/u), "1", expect.any(Headers));
    // An agent claiming Helpers but no channel group still receives the review scope, intersected with its claim.
    expect(bodies.at(-1)).toMatchObject({ groups: ["delegation", "helpers"] });
    expect(offers.every((offer) => offer === null)).toBe(true);
    const negotiated = { [subagents]: "2" };
    const view = await get("delegation", false, negotiated);
    expect(view.headers.get("vary")).toContain(subagents);
    expect(await view.json()).toMatchObject({ subagents: 2 });
    expect(offers.at(-1)).toBe("2");
    const dynamic = { ...edit, groups: ["delegation", "helpers", "telegram"], intent: { kind: "edit", basic: [], edits: [
      { kind: "rows", field: "subagents.profiles", rows: [{ handle: revision, cells: { models: "all", default: "parent" } }] },
    ] } };
    const before = forward.mock.calls.length;
    expect((await post(dynamic, true, { "X-Mono-Agent-Settings-Antigravity": "2" })).status).toBe(400);
    expect(forward.mock.calls.length).toBe(before);
    expect((await post(dynamic, false, negotiated)).status).toBe(200);
    expect(offers.at(-1)).toBe("2");
    expect(bodies.at(-1)).toMatchObject({ ...dynamic, groups: ["delegation"] });
    expect((await post(dynamic, true, negotiated)).status).toBe(200);
    expect(bodies.at(-1)).toMatchObject({ ...dynamic, groups: ["delegation", "helpers"] });
    expect(await (await get("delegation", true)).json()).not.toHaveProperty("subagents");
    expect(offers.at(-1)).toBeNull();
    olderOperator = true;
    expect(await (await get("delegation", true, negotiated)).json()).not.toHaveProperty("subagents");
  } finally { await web.stop(); }
});
