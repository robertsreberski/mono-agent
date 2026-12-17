import { parseSettingsV2Edit, parseSettingsV2Preview, SETTINGS_V2_ANTIGRAVITY_HEADER, SETTINGS_V2_SUBAGENT_ALL_MODELS_HEADER, settingsV2AntigravityNegotiated } from "../agent-settings-v2.js";
import { parseSettingsV2PreviewInput, parseSettingsV2RestartResult } from "../agent-settings-v2.js";
import { expect, it, vi } from "vitest";
import { SETTINGS_V2_SUBAGENT_AGENT_DEFAULT_HEADER, SETTINGS_V2_SUBAGENT_AGENT_DEFAULT_HEADER_VALUE,
  settingsV2SubagentAgentDefaultNegotiated, startTuiAdapter } from "../index.js";
import { AGENT_SETTINGS_CLAIM, AGENT_SETTINGS_FIELD_IDS, parseAgentSettingsPreviewInput, parseAgentSettingsSaveAndRestartResult, parseAgentSettingsSaveInput, parseAgentSettingsSnapshot } from "../agent-settings.js";
const processIdentity = { pid: process.pid, startedAt: new Date(performance.timeOrigin).toISOString() };
const base = { version: 1 as const, process: processIdentity };
const revision = "a".repeat(64);
const editInput = (edits: unknown) => ({ ...base, revision, intent: { kind: "edit", edits } });
const saveInput = { ...base, receipt: revision, confirmed: true };
it("rejects unknown edit ids and extra variant fields; preserves explicit false and zero", () => {
  const zero = { kind: "set", field: "runtime.maxTurns", value: 0 };
  expect(parseAgentSettingsPreviewInput(editInput([zero, { kind: "set", field: "runtime.model.context1M", value: false }]))).toEqual(editInput([zero, { kind: "set", field: "runtime.model.context1M", value: false }]));
  for (const edits of [[{ ...zero, field: "runtime.session.root" }], [{ ...zero, value: null }], [zero, zero], [{ kind: "routes", field: "runtime.fallbacks", rows: Array(33).fill({ model: "fictional:atlas" }) }], [{ kind: "unset", field: "runtime.model" }], [{ ...zero, restart: false }]]) {
    expect(() => parseAgentSettingsPreviewInput(editInput(edits))).toThrow();
  }
  expect(() => parseAgentSettingsSaveInput({ ...saveInput, restart: false })).toThrow();
  expect(() => parseAgentSettingsSaveInput({ ...saveInput, confirmed: false })).toThrow();
  expect(() => parseAgentSettingsSnapshot({ ...base, revision, fields: [], undo: "missing", catalog: "current", eligibleProviders: [] })).toThrow();
});
it("advertises its version, rejects malformed bytes and never leaks service error prose", async () => {
  const save = vi.fn(async () => { throw new Error("fictional private detail"); });
  const adapter = await startTuiAdapter({ port: 0, responder: { respond: async () => ({}) }, agentSettings: {
    read: async () => parseAgentSettingsSnapshot({ ...base, revision, catalog: "current", undo: "missing", eligibleProviders: [], fields: AGENT_SETTINGS_FIELD_IDS.map((id) => ({ id, saved: { state: "unset" }, loaded: { state: "unknown" }, hint: { defaultLabel: "Default", control: "text" }, availability: "editable" })) }),
    preview: async () => { throw new Error("fixture"); }, save,
  } });
  try {
    expect(await (await fetch(adapter.infoUrl)).json()).toMatchObject({ capabilities: { agentSettings: AGENT_SETTINGS_CLAIM }, startedAt: processIdentity.startedAt });
    const url = `${adapter.baseUrl}/v1/agent-settings`;
    const result = await fetch(url);
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toContain("no-store");
    const post = (body: string, origin?: string) => fetch(`${url}/save`, { method: "POST", headers: { "Content-Type": "application/json", ...(origin === undefined ? {} : { Origin: origin }) }, body });
    expect((await post(JSON.stringify(saveInput), "https://example.invalid")).status).toBe(400);
    expect((await post(`{"confirmed":false,${JSON.stringify(saveInput).slice(1)}`)).status).toBe(400);
    expect((await post(JSON.stringify({ value: "x".repeat(33000) }))).status).toBe(413);
    expect(save).not.toHaveBeenCalled();
    const failed = await post(JSON.stringify(saveInput));
    expect(failed.status).toBe(502);
    expect(await failed.text()).not.toContain("fictional private detail");
    // A failing preview service is reported as unavailable without its error text.
    const previewed = await fetch(`${url}/preview`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(editInput([{ kind: "set", field: "runtime.maxTurns", value: 0 }])) });
    expect(previewed.status).toBe(503);
    const previewBody = await previewed.text();
    expect(JSON.parse(previewBody)).toMatchObject({ error: { code: "agent_settings_unavailable" } });
    expect(previewBody).not.toContain("fixture");
  } finally { await adapter.stop(); }
});


it("keeps the v1 compound count closed while v2 supports composed larger reviews", () => {
  const response = { ...base, operationId: "fixture", restart: "accepted", save: { kind: "committed", savedAt: processIdentity.startedAt, changeCount: AGENT_SETTINGS_FIELD_IDS.length + 1 } };
  expect(() => parseAgentSettingsSaveAndRestartResult(response)).toThrow();
  expect(parseSettingsV2RestartResult({ ...response, version: 2 }).save.changeCount).toBe(AGENT_SETTINGS_FIELD_IDS.length + 1);
  expect(() => parseSettingsV2PreviewInput({ ...base, version: 2, revision, intent: { kind: "edit", basic: [], edits: [{ kind: "rows", field: "subagents.definitions", rows: [{ cells: { command: "/fictional/not-admitted" } }] }] } })).toThrow();
});


it("accepts an Antigravity model's efforts only as distinct known efforts mapped to distinct exact IDs", () => {
  const row = (antigravityEfforts: unknown) => parseSettingsV2Edit({ kind: "rows", field: "subagents.models",
    rows: [{ cells: { name: "nova", model: "@antigravity-cli", antigravityModel: "example-nova", antigravityEfforts } }] });
  expect(row(["low=example-nova-low", "high=example-nova-high"])).toMatchObject({ rows: [{ cells: { antigravityEfforts: ["low=example-nova-low", "high=example-nova-high"] } }] });
  for (const bad of [[], ["low"], ["=example-nova-low"], ["low="], ["ultra=example-nova-low"], ["low=example nova"], ["low=example-nova-low=x"],
    ["low=example-nova-low", "low=example-nova-high"], ["low=example-nova-low", "high=example-nova-low"], "low=example-nova-low", [7]]) {
    expect(() => row(bad)).toThrow();
  }  // No shared default mark: each profile picks its own default model.
  expect(() => parseSettingsV2Edit({ kind: "rows", field: "subagents.models", rows: [{ cells: { name: "nova", model: "@antigravity-cli", antigravityModel: "example-nova", default: true } }] })).toThrow();
});


it("carries all-model role choices only through an opted-in settings preview", async () => {
  const { SETTINGS_V2_SUBAGENT_ALL_MODELS_HEADER, SETTINGS_V2_SUBAGENT_ALL_MODELS_HEADER_VALUE, settingsV2SubagentAllModelsNegotiated } = await import("../agent-settings-v2.js");
  expect(SETTINGS_V2_SUBAGENT_ALL_MODELS_HEADER).toBe("X-Mono-Agent-Settings-Subagent-All-Models");
  expect(SETTINGS_V2_SUBAGENT_ALL_MODELS_HEADER_VALUE).toBe("1");
  expect(settingsV2SubagentAllModelsNegotiated("1", true, true)).toBe(true);
  expect(settingsV2SubagentAllModelsNegotiated("1", false, true)).toBe(false);
  expect(settingsV2SubagentAllModelsNegotiated("1", true, false)).toBe(false);
  for (const bad of [undefined, "2", "1, 1", "1 "]) expect(settingsV2SubagentAllModelsNegotiated(bad, true, true)).toBe(false);

  const edit = (modelChoices: unknown) => ({ kind: "rows", field: "subagents.definitions", rows: [{ cells: { model: "@choices", modelChoices, defaultModel: "local" } }] });
  const preview = (modelChoices: unknown) => ({ ...base, version: 2, revision, intent: { kind: "edit", basic: [], edits: [edit(modelChoices)] } });
  expect(parseSettingsV2Edit(edit("@all"))).toEqual(edit("@all"));
  expect(() => parseSettingsV2PreviewInput(preview("@all"))).toThrow();
  expect(() => parseSettingsV2PreviewInput(preview("@all"), { subagentAllModels: false })).toThrow();
  expect(parseSettingsV2PreviewInput(preview("@all"), { subagentAllModels: true })).toEqual(preview("@all"));
  for (const list of [["local", "backup"], Array.from({ length: 32 }, (_, i) => `choice-${i}`)]) {
    expect(parseSettingsV2PreviewInput(preview(list))).toEqual(preview(list));
  }
  for (const bad of [[], ["@all"], "all", "@ALL", "@all ", true, ["local", "local"], Array.from({ length: 33 }, (_, i) => `choice-${i}`)]) {
    expect(() => parseSettingsV2Edit(edit(bad))).toThrow();
  }
  const wrongCell = (field: string, cells: object) => () => parseSettingsV2Edit({ kind: "rows", field, rows: [{ cells }] });
  expect(wrongCell("subagents.definitions", { defaultModel: "@all" })).toThrow();
  expect(wrongCell("subagents.definitions", { antigravityChoices: "@all" })).toThrow();
  expect(wrongCell("subagents.models", { modelChoices: "@all" })).toThrow();
});

it("carries the all-model marker on Delegation and the effect in Review", async () => {
  const { parseSettingsV2Snapshot, SETTINGS_V2_FIELDS, SETTINGS_V2_FIELD_IDS } = await import("../agent-settings-v2.js");
  const common = { ...base, version: 2, revision, undo: "missing", knownTools: [], callableTools: [], peers: [], mcpServers: [], toolEvidence: "policy" };
  const allModels = { state: "value", value: [{ handle: "a".repeat(64), cells: { model: "@choices", modelChoices: "@all", defaultModel: "local" } }] };
  const fields = (group: string) => SETTINGS_V2_FIELD_IDS.filter((id) => SETTINGS_V2_FIELDS[id][0] === group)
    .map((id) => ({ id, saved: id === "subagents.definitions" ? allModels : { state: "unset" } }));
  const delegation = { ...common, group: "delegation", fields: fields("delegation"), antigravity: true };
  const negotiated = { ...delegation, subagentAllModels: true };
  expect(parseSettingsV2Snapshot(negotiated)).toEqual(negotiated);
  expect(() => parseSettingsV2Snapshot(delegation)).toThrow();
  expect(() => parseSettingsV2Snapshot({ ...negotiated, antigravity: undefined })).toThrow();
  expect(() => parseSettingsV2Snapshot({ ...negotiated, subagentAllModels: false })).toThrow();
  expect(() => parseSettingsV2Snapshot({ ...common, group: "tools", fields: fields("tools"), subagentAllModels: true })).toThrow();

  const review = { ...base, version: 2, revision, kind: "ready", intent: "edit", receipt: "a".repeat(64), expiresAt: processIdentity.startedAt,
    changes: [{ field: "subagents.definitions", before: { state: "unset" }, after: allModels }],
    basicChanges: [], warnings: [], basicIssues: [], issues: [], effects: [{ code: "subagent-all-models" }] };
  expect(parseSettingsV2Preview(review)).toEqual(review);
});

it("requires exact agent-default negotiation for both new and partial profile edits", async () => {
  const { settingsV2SubagentAllModelsNegotiated } = await import("../agent-settings-v2.js");
  const header = SETTINGS_V2_SUBAGENT_AGENT_DEFAULT_HEADER_VALUE;
  expect(SETTINGS_V2_SUBAGENT_AGENT_DEFAULT_HEADER).toBe("X-Mono-Agent-Settings-Subagent-Agent-Default");
  expect(header).toBe("1");
  expect(settingsV2SubagentAgentDefaultNegotiated(header, settingsV2SubagentAllModelsNegotiated("1", true, true))).toBe(true);
  for (const [helpers, antigravity] of [[false, true], [true, false]] as const) {
    expect(settingsV2SubagentAgentDefaultNegotiated(header, settingsV2SubagentAllModelsNegotiated("1", helpers, antigravity))).toBe(false);
  }
  for (const bad of [undefined, "2", "1, 1", "1 "]) expect(settingsV2SubagentAgentDefaultNegotiated(bad, true)).toBe(false);

  const scope = { subagentAllModels: true, subagentAgentDefault: true };
  const edit = (cells: object, handle?: string) => ({ kind: "rows", field: "subagents.definitions", rows: [{ cells, ...(handle === undefined ? {} : { handle }) }] });
  const preview = (rowEdit: unknown) => ({ ...base, version: 2, revision, intent: { kind: "edit", basic: [], edits: [rowEdit] } });
  const marker = { defaultModel: "@agent-default" };
  const all = { model: "@choices", modelChoices: "@all" };
  for (const request of [preview(edit({ ...all, ...marker })), preview(edit(marker, revision))]) {
    for (const oldScope of [undefined, { subagentAllModels: true }, { subagentAgentDefault: true }]) {
      expect(() => parseSettingsV2PreviewInput(request, oldScope)).toThrow();
    }
    expect(parseSettingsV2PreviewInput(request, scope)).toEqual(request);
    expect(() => parseSettingsV2PreviewInput({ ...request, ...scope })).toThrow();
  }
  for (const bad of [edit(marker), edit({ ...marker, model: "local" }, revision), edit({ ...all, ...marker, modelChoices: ["local"] }),
    edit({ ...marker, modelChoices: null }, revision), edit({ ...all, defaultModel: "@agent-default " }),
    edit({ ...all, defaultModel: "@Agent-Default" }), edit({ ...all, modelChoices: ["@agent-default"] })]) {
    expect(() => parseSettingsV2PreviewInput(preview(bad), scope)).toThrow();
  }
  const named = preview(edit({ ...all, defaultModel: "agent-default" }));
  expect(parseSettingsV2PreviewInput(named, { subagentAllModels: true })).toEqual(named);
});

it("exposes the agent-default capability only on opted-in Delegation snapshots", async () => {
  const { parseSettingsV2Snapshot, SETTINGS_V2_FIELDS, SETTINGS_V2_FIELD_IDS } = await import("../agent-settings-v2.js");
  const common = { ...base, version: 2, revision, undo: "missing", knownTools: [], callableTools: [], peers: [], mcpServers: [], toolEvidence: "policy" };
  const fields = (group: string, modelChoices: unknown = "@all") => SETTINGS_V2_FIELD_IDS.filter((id) => SETTINGS_V2_FIELDS[id][0] === group)
    .map((id) => ({ id, saved: id === "subagents.definitions" ? { state: "value", value: [{ handle: revision,
      cells: { model: "@choices", modelChoices, defaultModel: "@agent-default" } }] } : { state: "unset" } }));
  const delegation = { ...common, group: "delegation", fields: fields("delegation"), antigravity: true, subagentAllModels: true };
  const snapshot = { ...delegation, subagentAgentDefault: true };
  expect(parseSettingsV2Snapshot(snapshot)).toEqual(snapshot);
  expect(() => parseSettingsV2Snapshot(delegation)).toThrow();
  expect(() => parseSettingsV2Snapshot({ ...snapshot, subagentAgentDefault: false })).toThrow();
  expect(() => parseSettingsV2Snapshot({ ...snapshot, subagentAllModels: undefined })).toThrow();
  expect(() => parseSettingsV2Snapshot({ ...snapshot, antigravity: undefined })).toThrow();
  expect(() => parseSettingsV2Snapshot({ ...snapshot, fields: fields("delegation", ["local"]) })).toThrow();
  expect(() => parseSettingsV2Snapshot({ ...common, group: "tools", fields: fields("tools"), subagentAgentDefault: true })).toThrow();

  // Review uses the same full value shape without changing the existing effect vocabulary.
  const review = { ...base, version: 2, revision, kind: "ready", intent: "edit", receipt: revision, expiresAt: processIdentity.startedAt,
    changes: [{ field: "subagents.definitions", before: { state: "unset" }, after: snapshot.fields.find(({ id }) => id === "subagents.definitions")!.saved }],
    basicChanges: [], warnings: [], basicIssues: [], issues: [], effects: [{ code: "subagent-all-models" }] };
  expect(parseSettingsV2Preview(review)).toEqual(review);
});

it("carries deny-write syntax to the owning registry while keeping wire shape and collection limits", () => {
  const field = "sandbox.denyWrite";
  const value = ["/fictional/private/**", "future/", "bad\u0000pattern"];
  expect(parseSettingsV2Edit({ kind: "set", field, value })).toEqual({ kind: "set", field, value });
  expect(() => parseSettingsV2Edit({ kind: "set", field, value: [42] })).toThrow();
  expect(() => parseSettingsV2Edit({ kind: "set", field, value: Array(33).fill("future/") })).toThrow();
  const refused = { version: 2, process: { pid: 42, startedAt: "2030-01-02T12:00:00.000Z" }, revision: "a".repeat(64),
    intent: "edit", kind: "blocked", effects: [], warnings: [], changes: [], basicIssues: [], basicChanges: [], issues: [{ code: "invalid-value", field }] };
  expect(parseSettingsV2Preview(refused)).toEqual(refused);
});


it("rejects invisible Unicode prompt controls but allows ordinary multiline whitespace", () => {
  const edit = (prompt: string) => ({ kind: "rows", field: "subagents.definitions", rows: [{ cells: { prompt } }] });
  for (const char of ["\u0085", "\u202e", "\u200d", "\u0000"]) expect(() => parseSettingsV2Edit(edit(`Fictional${char}prompt`))).toThrow();
  expect(parseSettingsV2Edit(edit("Fictional\r\n\tprompt"))).toEqual(edit("Fictional\r\n\tprompt"));
});

it("closes provider row cells and web URL/order envelopes at the v2 boundary", async () => {
  const { parseSettingsV2Edit, parseSettingsV2Effects } = await import("../agent-settings-v2.js");
  const url = (value: string) => ({ kind: "set", field: "tools.web.search.ollama.baseUrl", value });
  for (const value of ["https://fake:password@example.com", "https://@example.com", "https://example.com?key=fictional", "https://example.com?", "https://example.com#"]) {
    expect(() => parseSettingsV2Edit(url(value))).toThrow("Invalid agent settings request.");
  }
  expect(parseSettingsV2Edit(url("https://example.com"))).toEqual(url("https://example.com"));
  for (const value of [[], ["parallel", "parallel"], ["fictional"]]) {
    expect(() => parseSettingsV2Edit({ kind: "set", field: "tools.web.search.backend", value })).toThrow();
  }
  const provider = (cells: object, model = {}) => ({ kind: "rows", field: "providers", rows: [{ cells, models: [{ cells: { name: "small", ...model } }] }] });
  for (const raw of [provider({ id: "atlas", apiKey: "fictional" }), provider({ id: "atlas" }, { "pricing.input_per_million": Infinity }),
    provider({ id: "atlas" }, { "pricing.input_per_million": -1 }), provider({ id: "atlas" }, { "capabilities.max_tokens": 0 }),
    provider({ id: "atlas" }, { "capabilities.max_tokens": 1.5 }), provider({ id: "atlas" }, { "capabilities.reasoning_mode": "fictional" }),
    provider({ id: "atlas" }, { "capabilities.arbitrary": "retained only" })]) expect(() => parseSettingsV2Edit(raw)).toThrow();
  expect(parseSettingsV2Edit(provider({ id: "atlas" }, { "pricing.input_per_million": 0.2 }))).toEqual(provider({ id: "atlas" }, { "pricing.input_per_million": 0.2 }));
  expect(() => parseSettingsV2Effects([{ code: "fetch-audience", order: ["searxng"] }])).toThrow();
  expect(() => parseSettingsV2Effects([{ code: "pi-diagnostics", order: ["local"] }])).toThrow();
});


it("accepts strict Ollama and unavailable price-probe effects without expanding other effect shapes", async () => {
  const { parseSettingsV2Effects } = await import("../agent-settings-v2.js");
  for (const strict of [true, false, undefined]) {
    const effects = [{ code: "ollama-credential-required", ...(strict === undefined ? {} : { strict }) }, { code: "pricing-probe-unavailable" }];
    expect(parseSettingsV2Effects(effects)).toEqual(effects);
  }
  expect(() => parseSettingsV2Effects([{ code: "ollama-credential-required", strict: "true" }])).toThrow();
  expect(() => parseSettingsV2Effects([{ code: "pricing-probe-unavailable", strict: false }])).toThrow();
});

it("reports Telegram watchdog fields on opt-in without breaking legacy v2 snapshots or receipts", async () => {
  const { registerAgentSettingsRoutes } = await import("../tui/agent-settings-routes.js");
  const { SETTINGS_V2_TELEGRAM_WATCHDOG_HEADER: header, SETTINGS_V2_FIELDS, SETTINGS_V2_FIELD_IDS } = await import("../agent-settings-v2.js");
  const handlers = new Map<string, Function>();
  const transport = { use: vi.fn(), get: (path: string, handler: Function) => handlers.set(path, handler),
    post: (path: string, ...steps: Function[]) => handlers.set(path, steps.at(-2)!) };
  const common = { process: processIdentity, version: 2, revision };
  const receipt = "b".repeat(64);
  const oldEffect = { code: "channel-activation", channel: "telegram", before: "Off", after: "On" };
  const watchdog = { code: "telegram-poll-watchdog-changed", channel: "telegram", pollWatchdog: { beforeMs: 120000, afterMs: 0 } };
  registerAgentSettingsRoutes(transport as unknown as import("express").Express, "", { v2: { groups: ["telegram"],
    read: async () => ({ ...common, group: "telegram", loadedTelegramPollWatchdogMs: 0,
      fields: SETTINGS_V2_FIELD_IDS.filter((id) => SETTINGS_V2_FIELDS[id][0] === "telegram").map((id) => ({ id, saved: { state: "unset" } })),
      undo: "missing", knownTools: [], callableTools: [], peers: [], mcpServers: [], toolEvidence: "policy" }),
    preview: async () => ({ ...common, kind: "ready", intent: "edit", receipt, expiresAt: "2030-01-02T12:05:00.000Z",
      changes: [{ field: "telegram.pollWatchdogMs", before: { state: "unset" }, after: { state: "value", value: 0 } }], basicChanges: [], basicIssues: [], warnings: [], issues: [], effects: [oldEffect, watchdog] }),
  } } as unknown as import("../agent-settings.js").AgentSettingsService);
  async function request(route: string, claim: boolean) {
    const req = { params: { group: "telegram" }, body: { ...common, intent: { kind: "edit", edits: [{ kind: "set", field: "telegram.pollWatchdogMs", value: 0 }], basic: [] } },
      get: (name: string) => claim && name === header ? "1" : undefined };
    const res = { type: vi.fn().mockReturnThis(), send: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn(), vary: vi.fn(), off: vi.fn() };
    await handlers.get(`/v2/agent-settings/${route}`)!(req, res);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.vary).toHaveBeenCalledWith(header);
    return JSON.parse(res.send.mock.calls[0]![0]);
  }
  expect(await request(":group", false)).not.toHaveProperty("loadedTelegramPollWatchdogMs");
  expect(await request(":group", true)).toHaveProperty("loadedTelegramPollWatchdogMs", 0);
  expect(await request("preview", false)).toMatchObject({ receipt, effects: [oldEffect] });
  expect(await request("preview", true)).toMatchObject({ receipt, effects: [oldEffect, watchdog] });
});

it("serves Scheduled jobs only to callers that send the Cron header", async () => {
  const { registerAgentSettingsRoutes } = await import("../tui/agent-settings-routes.js");
  const { SETTINGS_V2_CRON_HEADER: header } = await import("../agent-settings-v2.js");
  const handlers = new Map<string, Function>();
  const transport = { use: vi.fn(), get: (path: string, handler: Function) => handlers.set(path, handler),
    post: (path: string, ...steps: Function[]) => handlers.set(path, steps.at(-2)!) };
  const common = { process: processIdentity, version: 2, revision };
  const preview = vi.fn(async () => ({ ...common, kind: "no-op", intent: "undo", changes: [], basicChanges: [], basicIssues: [], warnings: [], issues: [], effects: [] }));
  const read = vi.fn(async () => ({ ...common, group: "cron", fields: [{ id: "cron.jobs", saved: { state: "unset" } }], undo: "missing", knownTools: [], callableTools: [], peers: [], mcpServers: [], toolEvidence: "policy",
    cron: { list: "none", rows: [], control: { state: "unknown" }, destinations: "unknown" } }));
  registerAgentSettingsRoutes(transport as unknown as import("express").Express, "", { v2: { groups: ["telegram", "cron"], read, preview } } as unknown as import("../agent-settings.js").AgentSettingsService);
  async function call(route: string, claim: boolean | string, body?: unknown) {
    const req = { params: { group: "cron" }, body, get: (name: string) => claim !== false && name === header ? claim === true ? "1" : claim : undefined };
    const res = { type: vi.fn().mockReturnThis(), send: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn(), vary: vi.fn(), off: vi.fn() };
    await handlers.get(`/v2/agent-settings/${route}`)!(req, res);
    return res;
  }
  expect((await call(":group", false)).json).toHaveBeenCalledWith({ error: expect.objectContaining({ code: "agent_settings_unsupported" }) });
  expect(read).not.toHaveBeenCalled();
  const served = await call(":group", true);
  expect(served.vary).toHaveBeenCalledWith(header);
  expect(JSON.parse(served.send.mock.calls[0]![0])).toMatchObject({ group: "cron", cron: { list: "none" } });
  const edit = { ...common, groups: ["telegram", "cron"], intent: { kind: "edit", basic: [], edits: [{ kind: "rows", field: "cron.jobs", rows: [] }] } };
  expect((await call("preview", false, edit)).json).toHaveBeenCalledWith({ error: expect.objectContaining({ code: "agent_settings_unsupported" }) });
  await call("preview", false, { ...common, groups: ["telegram", "cron"], intent: { kind: "undo" } });
  expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ groups: ["telegram"] }));
  await call("preview", true, { ...common, groups: ["telegram", "cron"], intent: { kind: "undo" } });
  expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ groups: ["telegram", "cron"] }));
  // The header value is pinned: any other value is an older console's request.
  for (const value of ["2", "1 ", "true"]) {
    expect((await call(":group", value)).json).toHaveBeenCalledWith({ error: expect.objectContaining({ code: "agent_settings_unsupported" }) });
    await call("preview", value, { ...common, groups: ["telegram", "cron"], intent: { kind: "undo" } });
    expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ groups: ["telegram"] }));
  }
});

it("parses Scheduled jobs rows, projection and effects strictly", async () => {
  const { parseSettingsV2Edit, parseSettingsV2Effects, parseSettingsV2Snapshot, parseSettingsV2Value, settingsV2CronScope } = await import("../agent-settings-v2.js");
  expect(settingsV2CronScope(["telegram", "cron"], false)).toEqual(["telegram"]);
  expect(settingsV2CronScope(["telegram", "cron"], true)).toEqual(["telegram", "cron"]);
  const row = { handle: "c".repeat(64), cells: { id: "morning-brief", enabled: true, expression: "30 6 * * 1-5", timezone: "Europe/Rome",
    prompt: { bytes: 40, digest: "0123456789ab" }, notify: true, notifyConversationId: "telegram:-1001234500011", effort: "high" }, preflight: true };
  expect(parseSettingsV2Value("cron.jobs", { state: "value", value: [row] })).toEqual({ state: "value", value: [row] });
  expect(() => parseSettingsV2Value("cron.jobs", { state: "value", value: [{ ...row, cells: { ...row.cells, preflight: ["node"] } }] })).toThrow();
  expect(() => parseSettingsV2Value("telegram.commands", { state: "value", value: [{ handle: row.handle, cells: {}, preflight: true }] })).toThrow();
  expect(() => parseSettingsV2Edit({ kind: "rows", field: "cron.jobs", rows: [{ cells: { id: "morning-brief", preflight: ["node", "check.js"] } }] })).toThrow();
  expect(() => parseSettingsV2Edit({ kind: "rows", field: "cron.jobs", rows: [{ cells: { id: "morning-brief", effort: "extreme" } }] })).toThrow();
  const snapshot = { version: 2, process: processIdentity, revision, group: "cron", fields: [{ id: "cron.jobs", saved: { state: "unset" }, environment: "MONO_AGENT_CRON_JOBS_JSON", unavailable: { code: "environment" } }],
    undo: "missing", knownTools: [], callableTools: [], peers: [], mcpServers: [], toolEvidence: "policy",
    cron: { list: "environment", rows: [{ source: "folder", id: "weekly-digest", file: "weekly-digest.md", expression: "0 9 * * 1", timezone: "UTC", enabled: true }],
      control: { state: "known", paused: ["seed-order"], resumed: [] }, destinations: [{ value: "web:new", label: "New web conversation" }] } };
  expect(parseSettingsV2Snapshot(snapshot)).toEqual(snapshot);
  expect(() => parseSettingsV2Snapshot({ ...snapshot, fields: [{ ...snapshot.fields[0], environment: "MONO_AGENT_CRON_PROMPT" }] })).toThrow();
  expect(() => parseSettingsV2Snapshot({ ...snapshot, cron: { ...snapshot.cron, rows: [{ ...snapshot.cron.rows[0], file: undefined }] } })).toThrow();
  expect(() => parseSettingsV2Snapshot({ ...snapshot, cron: { ...snapshot.cron, rows: [{ ...snapshot.cron.rows[0], prompt: "Private" }] } })).toThrow();
  expect(() => parseSettingsV2Snapshot({ ...snapshot, cron: { ...snapshot.cron, control: { state: "unknown", paused: [] } } })).toThrow();
  expect(() => parseSettingsV2Snapshot({ ...snapshot, group: "telegram" })).toThrow();
  const { cron: _projection, ...withoutCron } = snapshot;
  expect(() => parseSettingsV2Snapshot(withoutCron)).toThrow();
  const { SETTINGS_V2_FIELD_IDS, SETTINGS_V2_FIELDS } = await import("../agent-settings-v2.js");
  const telegram = { ...withoutCron, group: "telegram", fields: SETTINGS_V2_FIELD_IDS.filter((id) => SETTINGS_V2_FIELDS[id][0] === "telegram").map((id) => ({ id, saved: { state: "unset" } })) };
  expect(parseSettingsV2Snapshot(telegram)).toMatchObject({ group: "telegram" });
  expect(() => parseSettingsV2Snapshot({ ...telegram, cron: snapshot.cron })).toThrow();
  // Shell-only sources: the list flag needs a list the environment owns.
  const runOnly = { ...snapshot, cron: { ...snapshot.cron, runOnly: ["list", "folder"] } };
  expect(parseSettingsV2Snapshot(runOnly)).toEqual(runOnly);
  // Only this shell has an environment list: the group keeps the managed start's config list.
  const shellOnlyList = { ...snapshot, cron: { ...snapshot.cron, list: "config", runOnly: ["list"] } };
  expect(parseSettingsV2Snapshot(shellOnlyList)).toEqual(shellOnlyList);
  expect(() => parseSettingsV2Snapshot({ ...snapshot, cron: { ...snapshot.cron, runOnly: [] } })).toThrow();
  // Rows that are not the whole list say so; only `true` is a marker.
  const partial = { ...snapshot, cron: { ...snapshot.cron, partial: true } };
  expect(parseSettingsV2Snapshot(partial)).toEqual(partial);
  expect(() => parseSettingsV2Snapshot({ ...snapshot, cron: { ...snapshot.cron, partial: false } })).toThrow();
  const runOnlyPartial = { ...snapshot, cron: { ...snapshot.cron, runOnlyPartial: true } };
  expect(parseSettingsV2Snapshot(runOnlyPartial)).toEqual(runOnlyPartial);
  expect(() => parseSettingsV2Snapshot({ ...snapshot, cron: { ...snapshot.cron, runOnlyPartial: false } })).toThrow();
  expect(() => parseSettingsV2Snapshot({ ...snapshot, cron: { ...snapshot.cron, runOnly: ["folder", "folder"] } })).toThrow();
  expect(() => parseSettingsV2Snapshot({ ...snapshot, cron: { ...snapshot.cron, runOnly: ["shell"] } })).toThrow();
  const schedule = (name: string) => ({ name, before: { expression: "0 7 * * *", timezone: "UTC" }, after: { expression: "30 6 * * *", timezone: "Europe/Rome" } });
  const effects = [
    { code: "trigger-schedule-changed", channel: "cron", count: 4, schedules: [schedule("morning-brief"), schedule("harbor-digest"), schedule("seed-order")] },
    { code: "cron-override-retained", channel: "cron", count: 1, names: ["seed-order"], override: "paused" },
    { code: "cron-override-retained", channel: "cron", count: 1, names: ["retired"], override: "paused", removed: true },
    { code: "interaction-starts-run", channel: "cron", count: 1, names: ["seed-order"], pauseUnknown: true },
    { code: "preflight-armed", channel: "cron", count: 1, names: ["seed-order"], pauseUnknown: true },
    { code: "notification-destination-changed", channel: "cron", count: 2, targets: [{ name: "morning-brief", before: { kind: "inherited" }, after: { kind: "chosen", label: "Telegram · -1001234500011" } },
      { name: "harbor-digest", after: { kind: "off" } }] },
    { code: "trigger-route-changed", channel: "cron", count: 1, routes: [{ name: "morning-brief", before: {}, after: { model: "openai-codex:gpt-6.1-terra", effort: "high" } }] },
    { code: "trigger-volume-changed", channel: "cron", volume: { before: 1, after: 2 }, pauseUnknown: true },
  ];
  expect(parseSettingsV2Effects(effects)).toEqual(effects);
  expect(() => parseSettingsV2Effects([{ code: "trigger-volume-changed", channel: "cron" }])).toThrow();
  expect(() => parseSettingsV2Effects([{ code: "cron-override-retained", channel: "cron", names: ["seed-order"] }])).toThrow();
  expect(() => parseSettingsV2Effects([{ code: "preflight-armed", channel: "telegram", names: ["seed-order"] }])).toThrow();
  expect(() => parseSettingsV2Effects([{ code: "channel-activation", channel: "cron", before: "Off", after: "On" }])).toThrow();
  expect(() => parseSettingsV2Effects([{ code: "preflight-armed", channel: "cron", names: ["node scripts/check.js"] }])).toThrow();
  expect(() => parseSettingsV2Effects([{ code: "listener-auth-changed", channel: "webhook", override: "paused" }])).toThrow();
  // Per-job transitions are scoped to their code, bounded, named and complete.
  expect(() => parseSettingsV2Effects([{ ...effects[0], schedules: [{ ...schedule("morning-brief"), prompt: "Private" }] }])).toThrow();
  expect(() => parseSettingsV2Effects([{ code: "preflight-armed", channel: "cron", count: 1, schedules: [schedule("seed-order")] }])).toThrow();
  expect(() => parseSettingsV2Effects([{ code: "trigger-route-changed", channel: "cron", count: 1, targets: effects[5]!.targets }])).toThrow();
  expect(() => parseSettingsV2Effects([{ code: "notification-destination-changed", channel: "cron", count: 1, routes: effects[6]!.routes }])).toThrow();
  expect(() => parseSettingsV2Effects([{ ...effects[0], schedules: [{ name: "morning-brief", after: schedule("x").after }] }])).toThrow();
  expect(() => parseSettingsV2Effects([{ ...effects[0], schedules: [...effects[0]!.schedules!, schedule("weekly-digest")] }])).toThrow();
  expect(() => parseSettingsV2Effects([{ ...effects[0], count: 2 }])).toThrow();
  expect(() => parseSettingsV2Effects([{ ...effects[0], schedules: [] }])).toThrow();
  expect(() => parseSettingsV2Effects([{ ...effects[0], schedules: [schedule("morning-brief"), schedule("morning-brief")] }])).toThrow();
  expect(() => parseSettingsV2Effects([{ ...effects[5], targets: [{ name: "morning-brief", after: { kind: "off", label: "Telegram" } }] }])).toThrow();
  expect(() => parseSettingsV2Effects([{ ...effects[5], targets: [{ name: "morning-brief", after: { kind: "chosen" } }] }])).toThrow();
  expect(() => parseSettingsV2Effects([{ ...effects[0], names: ["morning-brief"] }])).toThrow();
  expect(() => parseSettingsV2Effects([{ code: "notification-destination-changed", channel: "cron", count: 1, before: "Off", after: "Inherited" }])).toThrow();
  // Schedules, destinations and models are configured changes when the pause state is unknown.
  for (const index of [0, 5, 6]) expect(parseSettingsV2Effects([{ ...effects[index], pauseUnknown: true }])).toEqual([{ ...effects[index], pauseUnknown: true }]);
  expect(() => parseSettingsV2Effects([{ ...effects[1], pauseUnknown: true }])).toThrow();
  expect(() => parseSettingsV2Effects([{ code: "interaction-starts-run", channel: "telegram", names: ["/brief"], pauseUnknown: true }])).toThrow();
  expect(() => parseSettingsV2Effects([{ ...effects[7], pauseUnknown: false }])).toThrow();
  // The removed marker belongs only to a kept Automations state, never to another effect.
  for (const index of [0, 3, 4, 5, 6, 7]) expect(() => parseSettingsV2Effects([{ ...effects[index], removed: true }])).toThrow();
  expect(() => parseSettingsV2Effects([{ ...effects[2], removed: false }])).toThrow();
  // A folder row is This run only only under a folder binding marked so, and only a folder row.
  const shellRow = { ...snapshot.cron.rows[0], runOnly: true };
  const shellFolder = { ...snapshot, cron: { ...snapshot.cron, rows: [shellRow], runOnly: ["folder"] } };
  expect(parseSettingsV2Snapshot(shellFolder)).toEqual(shellFolder);
  expect(() => parseSettingsV2Snapshot({ ...snapshot, cron: { ...snapshot.cron, rows: [shellRow] } })).toThrow();
  expect(() => parseSettingsV2Snapshot({ ...shellFolder, cron: { ...shellFolder.cron, rows: [{ ...shellRow, runOnly: false }] } })).toThrow();
  // A list row is This run only only under a list marked so.
  const shellListRow = { source: "environment", id: "harbor-sweep", expression: "15 2 * * *", timezone: "UTC", enabled: true, runOnly: true };
  const shellList = { ...snapshot, cron: { ...snapshot.cron, rows: [shellListRow], runOnly: ["list"] } };
  expect(parseSettingsV2Snapshot(shellList)).toEqual(shellList);
  expect(() => parseSettingsV2Snapshot({ ...shellFolder, cron: { ...shellFolder.cron, rows: [shellListRow] } })).toThrow();
  expect(() => parseSettingsV2Snapshot({ ...shellList, cron: { ...shellList.cron, rows: [shellRow] } })).toThrow();
});

it("names the unknown Cron key only on its own refusal, and names Automations changes", async () => {
  const { parseSettingsV2Preview } = await import("../agent-settings-v2.js");
  const { AGENT_SETTINGS_ERRORS } = await import("../agent-settings.js");
  const blocked = { version: 2, process: processIdentity, revision, intent: "edit", kind: "blocked", changes: [], basicChanges: [], warnings: [], basicIssues: [], effects: [],
    issues: [{ code: "cron-unknown-setting", field: "cron.jobs", key: "promptPath" }, { code: "destination-removed", field: "telegram.allowedChatIds" }, { code: "effort-unsupported", field: "cron.jobs" }] };
  expect(parseSettingsV2Preview(blocked)).toEqual(blocked);
  expect(() => parseSettingsV2Preview({ ...blocked, issues: [{ code: "cron-unknown-setting", field: "cron.jobs" }] })).toThrow();
  expect(() => parseSettingsV2Preview({ ...blocked, issues: [{ code: "duplicate-job", field: "cron.jobs", key: "promptPath" }] })).toThrow();
  expect(() => parseSettingsV2Preview({ ...blocked, issues: [{ code: "cron-unknown-setting", field: "cron.jobs", key: "prompt path" }] })).toThrow();
  // A start that would reject the job list is named, with a bounded reason, only on its own refusal.
  for (const start of ["managed", "shell"]) {
    const rejected = { ...blocked, issues: [{ code: "cron-start-rejected", field: "cron.jobs", start, reason: "too-many-jobs" }] };
    expect(parseSettingsV2Preview(rejected)).toEqual(rejected);
    // A folder trust failure in one start alone names that start, with no reason.
    const unsafe = { ...blocked, issues: [{ code: "unsafe-path", field: "cron.jobs", start }] };
    expect(parseSettingsV2Preview(unsafe)).toEqual(unsafe);
  }
  expect(parseSettingsV2Preview({ ...blocked, issues: [{ code: "unsafe-path" }] })).toMatchObject({ issues: [{ code: "unsafe-path" }] });
  for (const issue of [{ code: "unsafe-path", start: "managed" }, { code: "unsafe-path", field: "cron.jobs", start: "managed", reason: "invalid" },
    { code: "unsafe-path", field: "cron.jobs", start: "launchd" }, { code: "invalid-value", field: "cron.jobs", start: "shell" }]) {
    expect(() => parseSettingsV2Preview({ ...blocked, issues: [issue] })).toThrow();
  }
  for (const issue of [{ code: "cron-start-rejected", field: "cron.jobs", start: "shell" }, { code: "cron-start-rejected", field: "cron.jobs", reason: "invalid" },
    { code: "cron-start-rejected", start: "shell", reason: "invalid" }, { code: "cron-start-rejected", field: "cron.jobs", start: "launchd", reason: "invalid" },
    { code: "cron-start-rejected", field: "cron.jobs", start: "saved", reason: "invalid" },
    { code: "cron-start-rejected", field: "cron.jobs", start: "managed", reason: "Duplicate cron job id" }, { code: "duplicate-job", field: "cron.jobs", start: "shell", reason: "duplicate-job" }]) {
    expect(() => parseSettingsV2Preview({ ...blocked, issues: [issue] })).toThrow();
  }
  expect(AGENT_SETTINGS_ERRORS.agent_settings_automations_changed).toEqual([409, "Automations changed this job's pause after Review. Review again to see the current state."]);
});

it("serves Webhook endpoints only to callers that send the endpoints header", async () => {
  const { registerAgentSettingsRoutes } = await import("../tui/agent-settings-routes.js");
  const { SETTINGS_V2_ENDPOINTS_HEADER: header, SETTINGS_V2_CRON_HEADER: cronHeader } = await import("../agent-settings-v2.js");
  const handlers = new Map<string, Function>();
  const transport = { use: vi.fn(), get: (path: string, handler: Function) => handlers.set(path, handler),
    post: (path: string, ...steps: Function[]) => handlers.set(path, steps.at(-2)!) };
  const common = { process: processIdentity, version: 2, revision };
  const preview = vi.fn(async () => ({ ...common, kind: "no-op", intent: "undo", changes: [], basicChanges: [], basicIssues: [], warnings: [], issues: [], effects: [] }));
  const read = vi.fn(async () => ({ ...common, group: "webhook-endpoints", fields: [{ id: "webhook.endpoints", saved: { state: "unset" } }], undo: "missing", knownTools: [], callableTools: [], peers: [], mcpServers: [], toolEvidence: "policy",
    endpoints: { list: "none", rows: [{ source: "builtin", name: "default", path: "/webhook/invoke", enabled: true, mode: "sync" }], defaultMode: "sync", destinations: "unknown" } }));
  registerAgentSettingsRoutes(transport as unknown as import("express").Express, "", { v2: { groups: ["webhook", "cron", "webhook-endpoints"], read, preview } } as unknown as import("../agent-settings.js").AgentSettingsService);
  async function call(route: string, claim: boolean | string, body?: unknown, cron = false) {
    const req = { params: { group: "webhook-endpoints" }, body, get: (name: string) => name === cronHeader && cron ? "1" : claim !== false && name === header ? claim === true ? "1" : claim : undefined };
    const res = { type: vi.fn().mockReturnThis(), send: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn(), vary: vi.fn(), off: vi.fn() };
    await handlers.get(`/v2/agent-settings/${route}`)!(req, res);
    return res;
  }
  // A console that negotiated Scheduled jobs alone still never reads endpoints.
  expect((await call(":group", false, undefined, true)).json).toHaveBeenCalledWith({ error: expect.objectContaining({ code: "agent_settings_unsupported" }) });
  expect(read).not.toHaveBeenCalled();
  const served = await call(":group", true);
  expect(served.vary).toHaveBeenCalledWith(header);
  expect(JSON.parse(served.send.mock.calls[0]![0])).toMatchObject({ group: "webhook-endpoints", endpoints: { list: "none" } });
  const edit = { ...common, groups: ["webhook", "webhook-endpoints"], intent: { kind: "edit", basic: [], edits: [{ kind: "rows", field: "webhook.endpoints", rows: [] }] } };
  expect((await call("preview", false, edit, true)).json).toHaveBeenCalledWith({ error: expect.objectContaining({ code: "agent_settings_unsupported" }) });
  expect(preview).not.toHaveBeenCalled();
  await call("preview", false, { ...common, groups: ["webhook", "cron", "webhook-endpoints"], intent: { kind: "undo" } }, true);
  expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ groups: ["webhook", "cron"] }));
  await call("preview", true, { ...common, groups: ["webhook", "cron", "webhook-endpoints"], intent: { kind: "undo" } });
  expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ groups: ["webhook", "webhook-endpoints"] }));
  for (const value of ["2", "1 ", "true"]) {
    expect((await call(":group", value)).json).toHaveBeenCalledWith({ error: expect.objectContaining({ code: "agent_settings_unsupported" }) });
    await call("preview", value, { ...common, groups: ["webhook", "webhook-endpoints"], intent: { kind: "undo" } });
    expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ groups: ["webhook"] }));
  }
});

it("parses Webhook endpoint rows, projection, effects and refusals strictly", async () => {
  const { parseSettingsV2Edit, parseSettingsV2Effects, parseSettingsV2Snapshot, parseSettingsV2Value, parseSettingsV2Preview, settingsV2EndpointsScope, SETTINGS_V2_FIELD_IDS, SETTINGS_V2_FIELDS } = await import("../agent-settings-v2.js");
  expect(settingsV2EndpointsScope(["webhook", "webhook-endpoints"], false)).toEqual(["webhook"]);
  expect(settingsV2EndpointsScope(["webhook", "webhook-endpoints"], true)).toEqual(["webhook", "webhook-endpoints"]);
  const row = { handle: "d".repeat(64), cells: { name: "harbor-intake", path: "/hooks/harbor", enabled: true, mode: "async", prompt: { bytes: 40, digest: "0123456789ab" },
    notify: true, notifyConversationId: "telegram:-1001234500011", model: "openai-codex:gpt-6.1-terra", effort: "high", maxRunMs: 0 } };
  expect(parseSettingsV2Value("webhook.endpoints", { state: "value", value: [row] })).toEqual({ state: "value", value: [row] });
  const patterned = { ...row, cells: { ...row.cells, path: "/hooks/:id" }, pattern: true };
  expect(parseSettingsV2Value("webhook.endpoints", { state: "value", value: [patterned] })).toEqual({ state: "value", value: [patterned] });
  expect(() => parseSettingsV2Value("webhook.endpoints", { state: "value", value: [{ ...row, preflight: true }] })).toThrow();
  expect(() => parseSettingsV2Value("cron.jobs", { state: "value", value: [{ handle: row.handle, cells: {}, pattern: true }] })).toThrow();
  expect(() => parseSettingsV2Value("telegram.commands", { state: "value", value: [{ handle: row.handle, cells: {}, pattern: true }] })).toThrow();
  expect(() => parseSettingsV2Edit({ kind: "rows", field: "webhook.endpoints", rows: [{ cells: { name: "x", mode: "later" } }] })).toThrow();
  expect(() => parseSettingsV2Edit({ kind: "rows", field: "webhook.endpoints", rows: [{ cells: { name: "x", secret: "value" } }] })).toThrow();
  expect(SETTINGS_V2_FIELDS["webhook.endpoints"].slice(0, 2)).toEqual(["webhook-endpoints", "webhook"]);
  const snapshot = { version: 2, process: processIdentity, revision, group: "webhook-endpoints",
    fields: [{ id: "webhook.endpoints", saved: { state: "unset" }, environment: "MONO_AGENT_WEBHOOK_ENDPOINTS_JSON", unavailable: { code: "environment" } }],
    undo: "missing", knownTools: [], callableTools: [], peers: [], mcpServers: [], toolEvidence: "policy",
    endpoints: { list: "environment", defaultMode: "sync", rows: [{ source: "environment", name: "atlas", path: "/hooks/atlas", enabled: true, mode: "sync" },
      { source: "folder", name: "grove", path: "/hooks/:id", enabled: false, mode: "async", file: "webhook/grove.md", pattern: true }],
      destinations: [{ value: "web:new", label: "New web conversation" }], inherited: { value: "telegram:-1001234500011", label: "Telegram · -1001234500011" } } };
  expect(parseSettingsV2Snapshot(snapshot)).toEqual(snapshot);
  const builtin = { ...snapshot, fields: [{ id: "webhook.endpoints", saved: { state: "unset" } }],
    endpoints: { ...snapshot.endpoints, list: "none", rows: [{ source: "builtin", name: "default", path: "/webhook/invoke", enabled: true, mode: "sync" }] } };
  expect(parseSettingsV2Snapshot(builtin)).toEqual(builtin);
  const bad = (endpoints: object) => () => parseSettingsV2Snapshot({ ...snapshot, endpoints: { ...snapshot.endpoints, ...endpoints } });
  expect(bad({ rows: [{ ...snapshot.endpoints.rows[1], file: undefined }] })).toThrow();
  expect(bad({ rows: [{ ...snapshot.endpoints.rows[0], prompt: "Private" }] })).toThrow();
  expect(bad({ rows: [{ ...snapshot.endpoints.rows[0], mode: "later" }] })).toThrow();
  // A start from this shell may load the built-in endpoint instead of the managed start's older fields.
  const shellBuiltin = { ...snapshot, endpoints: { ...snapshot.endpoints, list: "legacy", runOnly: ["list"], rows: [
    { source: "legacy", name: "default", path: "/hooks/legacy", enabled: true, mode: "sync" }, { ...builtin.endpoints.rows[0], runOnly: true }] } };
  expect(parseSettingsV2Snapshot(shellBuiltin)).toEqual(shellBuiltin);
  expect(bad({ rows: [{ ...builtin.endpoints.rows[0], runOnly: true }] })).toThrow();
  // Or instead of the managed start's folder endpoints, when only this shell's folder is empty.
  const folderOnly = { ...snapshot, endpoints: { ...snapshot.endpoints, list: "none", runOnly: ["folder"], rows: [
    { source: "folder", name: "seed-relay", path: "/hooks/seed", enabled: true, mode: "sync", file: "webhook/seed-relay.md" }, { ...builtin.endpoints.rows[0], runOnly: true }] } };
  expect(parseSettingsV2Snapshot(folderOnly)).toEqual(folderOnly);
  expect(bad({ rows: [{ ...builtin.endpoints.rows[0], pattern: true }] })).toThrow();
  expect(bad({ rows: [builtin.endpoints.rows[0], builtin.endpoints.rows[0]] })).toThrow();
  expect(bad({ rows: [{ ...snapshot.endpoints.rows[0], runOnly: true }] })).toThrow();
  expect(bad({ partial: false })).toThrow();
  expect(bad({ defaultMode: undefined })).toThrow();
  expect(parseSettingsV2Snapshot({ ...snapshot, endpoints: { ...snapshot.endpoints, rows: [{ ...snapshot.endpoints.rows[0], runOnly: true }], runOnly: ["list"], partial: true } }))
    .toMatchObject({ endpoints: { runOnly: ["list"], partial: true } });
  expect(() => parseSettingsV2Snapshot({ ...snapshot, fields: [{ ...snapshot.fields[0], environment: "MONO_AGENT_WEBHOOK_PATH" }] })).toThrow();
  const { endpoints: _projection, ...withoutEndpoints } = snapshot;
  expect(() => parseSettingsV2Snapshot(withoutEndpoints)).toThrow();
  const webhook = { ...withoutEndpoints, group: "webhook", fields: SETTINGS_V2_FIELD_IDS.filter((id) => SETTINGS_V2_FIELDS[id][0] === "webhook").map((id) => ({ id, saved: { state: "unset" } })) };
  expect(parseSettingsV2Snapshot(webhook)).toMatchObject({ group: "webhook" });
  expect(() => parseSettingsV2Snapshot({ ...webhook, endpoints: snapshot.endpoints })).toThrow();
  const effects = [
    { code: "endpoint-path-changed", channel: "webhook-endpoints", count: 1, paths: [{ name: "harbor-intake", before: "/hooks/harbor", after: "/hooks/harbor-v2" }] },
    { code: "builtin-endpoint-changed", channel: "webhook-endpoints", builtin: "returns" },
    { code: "endpoint-mode-changed", channel: "webhook-endpoints", count: 1, modes: [{ name: "harbor-intake", before: "sync", after: "async" }] },
    { code: "interaction-starts-run", channel: "webhook-endpoints", count: 1, names: ["harbor-intake"] },
    { code: "notification-destination-changed", channel: "webhook-endpoints", count: 1, targets: [{ name: "harbor-intake", after: { kind: "chosen", label: "Telegram · -1001234500011" } }] },
    { code: "trigger-route-changed", channel: "webhook-endpoints", count: 1, routes: [{ name: "harbor-intake", after: { model: "openai-codex:gpt-6.1-terra" } }] },
    { code: "trigger-volume-changed", channel: "webhook-endpoints", volume: { before: 1, after: 2 } },
  ];
  expect(parseSettingsV2Effects(effects)).toEqual(effects);
  // Endpoint codes belong to the endpoints group; Cron-only parameters and codes stay Cron's.
  for (const effect of [{ ...effects[0], channel: "cron" }, { ...effects[1], channel: "webhook" }, { ...effects[1], builtin: "gone" }, { code: "builtin-endpoint-changed", channel: "webhook-endpoints" },
    { ...effects[0], paths: [{ name: "harbor-intake", after: "/hooks/harbor-v2" }] }, { ...effects[0], count: undefined }, { ...effects[0], paths: [{ ...effects[0]!.paths![0], name: "two words" }] },
    { ...effects[2], modes: [{ name: "harbor-intake", before: "sync", after: "later" }] }, { ...effects[3], pauseUnknown: true }, { ...effects[6], pauseUnknown: true },
    { code: "trigger-schedule-changed", channel: "webhook-endpoints", count: 1 }, { code: "preflight-armed", channel: "webhook-endpoints", count: 1, names: ["x"] },
    { ...effects[4], paths: effects[0]!.paths }, { ...effects[0], names: ["harbor-intake"] }, { ...effects[1], removed: true }]) {
    expect(() => parseSettingsV2Effects([effect]), JSON.stringify(effect)).toThrow();
  }
  const blocked = { version: 2, process: processIdentity, revision, intent: "edit", kind: "blocked", changes: [], basicChanges: [], warnings: [], basicIssues: [], effects: [], issues: [] };
  const issues = [[{ code: "endpoint-unknown-setting", field: "webhook.endpoints", key: "secretHeader" }], [{ code: "endpoint-start-rejected", field: "webhook.endpoints", start: "shell", reason: "duplicate-endpoint" }],
    [{ code: "unsafe-path", field: "webhook.endpoints", start: "managed" }], [{ code: "duplicate-endpoint", field: "webhook.endpoints" }], [{ code: "endpoint-path-pattern", field: "webhook.endpoints" }],
    [{ code: "endpoint-path-overlap", field: "webhook.endpoints" }], [{ code: "endpoint-legacy", field: "webhook.endpoints" }], [{ code: "endpoint-legacy-revealed", field: "webhook.endpoints" }]];
  for (const list of issues) expect(parseSettingsV2Preview({ ...blocked, issues: list })).toEqual({ ...blocked, issues: list });
  for (const issue of [{ code: "endpoint-unknown-setting", field: "webhook.endpoints" }, { code: "endpoint-unknown-setting", field: "cron.jobs", key: "promptPath" },
    { code: "endpoint-start-rejected", field: "cron.jobs", start: "shell", reason: "invalid" }, { code: "endpoint-start-rejected", field: "webhook.endpoints", start: "shell", reason: "too-many-jobs" },
    { code: "cron-start-rejected", field: "webhook.endpoints", start: "shell", reason: "invalid" }, { code: "endpoint-start-rejected", field: "webhook.endpoints", reason: "invalid" }]) {
    expect(() => parseSettingsV2Preview({ ...blocked, issues: [issue] }), JSON.stringify(issue)).toThrow();
  }
});

it("negotiates the folder group and filters its scope independently of Scheduled jobs", async () => {
  const { registerAgentSettingsRoutes } = await import("../tui/agent-settings-routes.js");
  const { SETTINGS_V2_TRIGGER_FOLDERS_HEADER: header, SETTINGS_V2_CRON_HEADER: cronHeader } = await import("../agent-settings-v2.js");
  const handlers = new Map<string, Function>();
  const transport = { use: vi.fn(), get: (path: string, handler: Function) => handlers.set(path, handler),
    post: (path: string, ...steps: Function[]) => handlers.set(path, steps.at(-2)!) };
  const common = { process: processIdentity, version: 2, revision };
  const preview = vi.fn(async () => ({ ...common, kind: "no-op", intent: "undo", changes: [], basicChanges: [], basicIssues: [], warnings: [], issues: [], effects: [] }));
  const read = vi.fn(async () => ({ ...common, group: "trigger-folders", fields: (["cron.dir", "webhook.dir"] as const).map((id) => ({ id, saved: { state: "unset" }, folderBinding: { managed: { source: "default", state: "missing" } } })), undo: "missing", knownTools: [], callableTools: [], peers: [], mcpServers: [], toolEvidence: "policy" }));
  registerAgentSettingsRoutes(transport as unknown as import("express").Express, "", { v2: { groups: ["webhook", "cron", "trigger-folders"], read, preview } } as unknown as import("../agent-settings.js").AgentSettingsService);
  async function call(route: string, claim: boolean | string, body?: unknown, cron = false) {
    const req = { params: { group: "trigger-folders" }, body, get: (name: string) => name === cronHeader && cron ? "1" : claim !== false && name === header ? claim === true ? "1" : claim : undefined };
    const res = { type: vi.fn().mockReturnThis(), send: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn(), vary: vi.fn(), off: vi.fn() };
    await handlers.get(`/v2/agent-settings/${route}`)!(req, res);
    return res;
  }
  // A console that negotiated Scheduled jobs alone still never reads folders.
  expect((await call(":group", false, undefined, true)).json).toHaveBeenCalledWith({ error: expect.objectContaining({ code: "agent_settings_unsupported" }) });
  expect(read).not.toHaveBeenCalled();
  const served = await call(":group", true);
  expect(served.vary).toHaveBeenCalledWith(header);
  expect(JSON.parse(served.send.mock.calls[0]![0])).toMatchObject({ group: "trigger-folders", fields: [expect.objectContaining({ id: "cron.dir" }), expect.objectContaining({ id: "webhook.dir" })] });
  const edit = { ...common, groups: ["webhook", "trigger-folders"], intent: { kind: "edit", basic: [], edits: [{ kind: "set", field: "webhook.dir", value: "grove" }] } };
  expect((await call("preview", false, edit, true)).json).toHaveBeenCalledWith({ error: expect.objectContaining({ code: "agent_settings_unsupported" }) });
  expect(preview).not.toHaveBeenCalled();
  await call("preview", false, { ...common, groups: ["webhook", "cron", "trigger-folders"], intent: { kind: "undo" } }, true);
  expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ groups: ["webhook", "cron"] }));
  await call("preview", true, { ...common, groups: ["webhook", "cron", "trigger-folders"], intent: { kind: "undo" } });
  expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ groups: ["webhook", "trigger-folders"] }));
  for (const value of ["2", "1 ", "true"]) {
    expect((await call(":group", value)).json).toHaveBeenCalledWith({ error: expect.objectContaining({ code: "agent_settings_unsupported" }) });
    await call("preview", value, { ...common, groups: ["webhook", "trigger-folders"], intent: { kind: "undo" } });
    expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ groups: ["webhook"] }));
  }
});

it("bounds folder projections and restricts folder start markers to their scope", async () => {
  const { parseSettingsV2Snapshot, parseSettingsV2Effects, parseSettingsV2Preview } = await import("../agent-settings-v2.js");
  const found = { source: "default", state: "found", count: 2 };
  const common = { version: 2, process: processIdentity, revision };
  const projected = (managed: object) => ({ id: "cron.dir", saved: { state: "unset" }, folderBinding: { managed } });
  const snapshot = { ...common, group: "trigger-folders", undo: "missing", knownTools: [], callableTools: [], peers: [], mcpServers: [], toolEvidence: "policy", fields: [
    projected(found), { id: "webhook.dir", saved: { state: "unset" }, folderBinding: { managed: { source: "default", state: "missing" } } },
  ] };
  expect(parseSettingsV2Snapshot(snapshot)).toEqual(snapshot);
  const environment = { source: "environment", state: "unsafe", environment: "MONO_AGENT_CRON_DIR" };
  const owned = { ...snapshot, fields: [projected(environment), snapshot.fields[1]] };
  expect(parseSettingsV2Snapshot(owned)).toEqual(owned);
  for (const bad of [{ ...environment, environment: "MONO_AGENT_WEBHOOK_DIR" }, { ...environment, environment: "fictional/path" }, { ...found, environment: "MONO_AGENT_CRON_DIR" }]) {
    expect(() => parseSettingsV2Snapshot({ ...snapshot, fields: [projected(bad), snapshot.fields[1]] })).toThrow();
  }
  const outside = (options: object) => ({ ...snapshot, fields: [{ ...snapshot.fields[0], folderBinding: options }, snapshot.fields[1]] });
  const kept = { managed: { source: "config", state: "found", count: 0 }, outside: true, kept: true };
  expect(parseSettingsV2Snapshot(outside(kept))).toEqual(outside(kept));
  expect(() => parseSettingsV2Snapshot(outside({ ...kept, kept: undefined }))).toThrow();
  expect(() => parseSettingsV2Snapshot(outside({ ...kept, managed: found }))).toThrow();
  for (const bad of [{ ...found, count: 65 }, { ...found, count: undefined }, { ...found, state: "oversized" }, { ...found, path: "/fictional/path" }]) {
    expect(() => parseSettingsV2Snapshot({ ...snapshot, fields: [projected(bad), snapshot.fields[1]] })).toThrow();
  }
  expect(() => parseSettingsV2Snapshot({ ...snapshot, group: "tools", fields: [{ ...projected(found), id: "tools.allowedTools" }] })).toThrow();
  const effect = { code: "folder-jobs-removed", channel: "cron", start: "managed", count: 1, names: ["grove"] };
  expect(parseSettingsV2Effects([effect, { ...effect, start: "shell" }])).toHaveLength(2);
  expect(() => parseSettingsV2Effects([{ ...effect, start: undefined }])).toThrow();
  expect(() => parseSettingsV2Effects([{ code: "interaction-starts-run", channel: "slack", start: "managed" }])).toThrow();
  const blocked = { ...common, kind: "blocked", intent: "edit", changes: [], basicChanges: [], basicIssues: [], warnings: [], effects: [] };
  const issue = { code: "trigger-folder-rejected", field: "webhook.dir", start: "shell", reason: "path-overlap" };
  expect(parseSettingsV2Preview({ ...blocked, issues: [issue] })).toMatchObject({ issues: [issue] });
  expect(() => parseSettingsV2Preview({ ...blocked, issues: [{ ...issue, field: "webhook.endpoints" }] })).toThrow();
});

it("serves the Helpers group, its projection and scoped effects only to negotiated callers", async () => {
  const { registerAgentSettingsRoutes } = await import("../tui/agent-settings-routes.js");
  const { SETTINGS_V2_HELPERS_HEADER: header, SETTINGS_V2_FIELDS, SETTINGS_V2_FIELD_IDS, parseSettingsV2Snapshot, parseSettingsV2Effects } = await import("../agent-settings-v2.js");
  const handlers = new Map<string, Function>();
  const transport = { use: vi.fn(), get: (path: string, handler: Function) => handlers.set(path, handler),
    post: (path: string, ...steps: Function[]) => handlers.set(path, steps.at(-2)!) };
  const common = { process: processIdentity, version: 2, revision };
  const background = { support: "supported", saved: { enabled: false, maxActivePerConversation: 4, maxConcurrent: 8, unprotectedState: false, maxQueued: 8, maxQueueAgeMs: 300_000, maxChainDepth: 4 },
    protection: { required: false, retainedRoots: 0 }, defaults: { maxActivePerConversation: 4, maxConcurrent: 8 }, caps: { maxActivePerConversation: 8, maxConcurrent: 32 }, loaded: { state: "unknown" } };
  const helpersSnapshot = { ...common, group: "helpers", fields: SETTINGS_V2_FIELD_IDS.filter((id) => SETTINGS_V2_FIELDS[id][0] === "helpers").map((id) => ({ id, saved: { state: "unset" } })),
    undo: "missing", knownTools: [], callableTools: [], peers: [], mcpServers: [], toolEvidence: "policy", background };
  expect(parseSettingsV2Snapshot(helpersSnapshot)).toEqual(helpersSnapshot);
  expect(() => parseSettingsV2Snapshot({ ...helpersSnapshot, background: undefined })).toThrow();
  expect(() => parseSettingsV2Snapshot({ ...helpersSnapshot, background: { ...background, saved: { ...background.saved, maxActivePerConversation: 9 } } })).toThrow();
  expect(() => parseSettingsV2Snapshot({ ...helpersSnapshot, background: { ...background, stateDir: "/private" } })).toThrow();
  expect(() => parseSettingsV2Snapshot({ ...helpersSnapshot, background: { ...background, loaded: { state: "off", unprotectedState: "no" } } })).toThrow();
  // Helpers effects always name their scope, so earlier filters can drop them.
  expect(parseSettingsV2Effects([{ code: "background-enabled", channel: "helpers" }])).toEqual([{ code: "background-enabled", channel: "helpers" }]);
  expect(() => parseSettingsV2Effects([{ code: "background-enabled" }])).toThrow();
  expect(() => parseSettingsV2Effects([{ code: "background-enabled", channel: "cron" }])).toThrow();
  expect(() => parseSettingsV2Effects([{ code: "delegation-expanded", channel: "helpers" }])).toThrow();
  // The JSON-only trusted-host gate has no field id.
  expect(() => parseSettingsV2Edit({ kind: "set", field: "processJobs.unsafeAllowUnprotectedState", value: true })).toThrow();
  const read = vi.fn(async (group: string) => group === "helpers" ? helpersSnapshot : { ...common, group: "delegation",
    fields: SETTINGS_V2_FIELD_IDS.filter((id) => SETTINGS_V2_FIELDS[id][0] === "delegation").map((id) => ({ id, saved: { state: "unset" } })),
    undo: "missing", knownTools: [], callableTools: [], peers: [], mcpServers: [], toolEvidence: "policy" });
  const preview = vi.fn(async () => ({ ...common, kind: "no-op", intent: "undo", changes: [], basicChanges: [], basicIssues: [], warnings: [], issues: [], effects: [] }));
  registerAgentSettingsRoutes(transport as unknown as import("express").Express, "", { v2: { groups: ["delegation", "helpers"], read, preview } } as unknown as import("../agent-settings.js").AgentSettingsService);
  async function call(route: string, group: string, claim: boolean, body?: unknown) {
    const req = { params: { group }, body, get: (name: string) => claim && name === header ? "1" : undefined };
    const res = { type: vi.fn().mockReturnThis(), send: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn(), vary: vi.fn(), off: vi.fn() };
    await handlers.get(`/v2/agent-settings/${route}`)!(req, res);
    return res;
  }
  expect((await call(":group", "helpers", false)).json).toHaveBeenCalledWith({ error: expect.objectContaining({ code: "agent_settings_unsupported" }) });
  expect((await call(":group", "helpers", true)).vary).toHaveBeenCalledWith(header);
  await call(":group", "delegation", false);
  expect(read).toHaveBeenLastCalledWith("delegation", { helpers: false });
  await call(":group", "delegation", true);
  expect(read).toHaveBeenLastCalledWith("delegation", { helpers: true });
  const edit = { ...common, groups: ["delegation", "helpers"], intent: { kind: "edit", basic: [], edits: [{ kind: "set", field: "processJobs.enabled", value: true }] } };
  expect((await call("preview", "", false, edit)).json).toHaveBeenCalledWith({ error: expect.objectContaining({ code: "agent_settings_unsupported" }) });
  await call("preview", "", false, { ...common, groups: ["delegation", "helpers"], intent: { kind: "undo" } });
  expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ groups: ["delegation"] }));
  await call("preview", "", true, { ...common, groups: ["delegation", "helpers"], intent: { kind: "undo" } });
  expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ groups: ["delegation", "helpers"] }));
  // Antigravity CLI profile cells are their own capability, read and reviewed only under their header.
  const antigravity = async (route: string, group: string, body?: unknown, all = false, agentDefault = false) => {
    const req = { params: { group }, body, get: (name: string) => name === SETTINGS_V2_ANTIGRAVITY_HEADER ? "2"
      : name === header || all && name === SETTINGS_V2_SUBAGENT_ALL_MODELS_HEADER
        || agentDefault && name === SETTINGS_V2_SUBAGENT_AGENT_DEFAULT_HEADER ? "1" : undefined };
    const res = { type: vi.fn().mockReturnThis(), send: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn(), vary: vi.fn(), off: vi.fn() };
    await handlers.get(`/v2/agent-settings/${route}`)!(req, res);
    return res;
  };
  expect((await antigravity(":group", "delegation")).vary).toHaveBeenCalledWith(SETTINGS_V2_ANTIGRAVITY_HEADER);
  expect(read).toHaveBeenLastCalledWith("delegation", { helpers: true, antigravity: true });
  await antigravity("preview", "", { ...common, groups: ["delegation", "helpers"], intent: { kind: "undo" } });
  expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ groups: ["delegation", "helpers"] }), { antigravity: true });
  const oldPreview = { ...common, groups: ["delegation", "helpers"], intent: { kind: "edit", basic: [],
    edits: [{ kind: "rows", field: "subagents.definitions", rows: [{ cells: { model: "@choices", modelChoices: "@all", defaultModel: "local" } }] }] } };
  preview.mockClear();
  expect((await antigravity("preview", "", oldPreview)).status).toHaveBeenCalledWith(400);
  expect(preview).not.toHaveBeenCalled();
  expect((await antigravity(":group", "delegation", undefined, true)).vary).toHaveBeenCalledWith(SETTINGS_V2_SUBAGENT_ALL_MODELS_HEADER);
  expect(read).toHaveBeenLastCalledWith("delegation", { helpers: true, antigravity: true, subagentAllModels: true });
  await antigravity("preview", "", oldPreview, true);
  expect(preview).toHaveBeenLastCalledWith(expect.objectContaining(oldPreview), { antigravity: true, subagentAllModels: true });
  const defaultPreview = { ...oldPreview, intent: { ...oldPreview.intent, edits: [{ kind: "rows", field: "subagents.definitions", rows: [
    { handle: revision, cells: { defaultModel: "@agent-default" } },
  ] }] } };
  preview.mockClear();
  expect((await antigravity("preview", "", defaultPreview, true)).status).toHaveBeenCalledWith(400);
  expect((await antigravity("preview", "", defaultPreview, false, true)).status).toHaveBeenCalledWith(400);
  expect(preview).not.toHaveBeenCalled();
  expect((await antigravity(":group", "delegation", undefined, true, true)).vary).toHaveBeenCalledWith(SETTINGS_V2_SUBAGENT_AGENT_DEFAULT_HEADER);
  expect(read).toHaveBeenLastCalledWith("delegation", { helpers: true, antigravity: true, subagentAllModels: true, subagentAgentDefault: true });
  await antigravity("preview", "", defaultPreview, true, true);
  expect(preview).toHaveBeenLastCalledWith(expect.objectContaining(defaultPreview), { antigravity: true, subagentAllModels: true, subagentAgentDefault: true });
  expect(settingsV2AntigravityNegotiated("1")).toBe(false);
  expect(settingsV2AntigravityNegotiated("2")).toBe(true);
  // Model discovery is an explicit, negotiated POST only.
  expect(handlers.get("/v2/agent-settings/antigravity-models")).toBeDefined();

  const delegation = await read("delegation");
  const unsolicited = { ...delegation, antigravity: true, subagentAllModels: true, subagentAgentDefault: true };
  read.mockResolvedValueOnce(unsolicited);
  expect((await antigravity(":group", "delegation", undefined, true)).send).not.toHaveBeenCalled();
  expect(parseSettingsV2Snapshot({ ...delegation, antigravity: true }).antigravity).toBe(true);
  expect(() => parseSettingsV2Snapshot({ ...delegation, antigravity: false })).toThrow();
  expect(() => parseSettingsV2Snapshot({ ...helpersSnapshot, antigravity: true })).toThrow();
});
