import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import Ajv from "ajv";
import { assertRouteCoverage, discoverRoutes } from "../../scripts/contract/route-coverage.mjs";
import { browserCostWire } from "../cost-wire.ts";
import { parseSettingsV2PreviewInput, parseSettingsV2Snapshot } from "@mono-agent/channel-operator/client";
import { SUBAGENTS_SNAPSHOT, SUBAGENTS_PREVIEW_INPUT } from "../../scripts/contract/fixtures.ts";

it("uses operator-decodable subagent snapshot and partial edit fixtures", () => {
  const snapshot = parseSettingsV2Snapshot(SUBAGENTS_SNAPSHOT);
  expect(snapshot).toEqual(SUBAGENTS_SNAPSHOT);
  expect(snapshot.subagents).toBe(2);
  expect(() => parseSettingsV2PreviewInput(SUBAGENTS_PREVIEW_INPUT)).toThrow();
  expect(parseSettingsV2PreviewInput(SUBAGENTS_PREVIEW_INPUT, { subagents: true })).toEqual(SUBAGENTS_PREVIEW_INPUT);
});

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const schema = JSON.parse(read("../../schema/console-api.v1.schema.json"));
const manifest = JSON.parse(read("../../schema/console-api.v1.routes.json"));
const { fixtures } = JSON.parse(read("../../schema/console-api.v1.fixtures.json"));
const server = read("../server.ts");
const ajv = new Ajv({ strict: false, allErrors: true });
ajv.addSchema(schema);
const validate = (type, value) => ajv.getSchema(`${schema.$id}#/definitions/${type}`)(value);
const byName = (name) => fixtures.find((fixture) => fixture.name === name);
function discriminators(node) {
  if (node.$ref) return discriminators(schema.definitions[decodeURIComponent(node.$ref.split("/").at(-1))]);
  return node.properties?.type?.const ? [node.properties.type.const] : (node.anyOf ?? node.allOf ?? []).flatMap(discriminators);
}

describe("published console API v1", () => {
  it.each(fixtures.map((fixture) => [fixture.name, fixture]))("validates %s", (_name, fixture) => {
    const check = ajv.getSchema(`${schema.$id}#/definitions/${fixture.type}`);
    expect(check(fixture.value), ajv.errorsText(check.errors)).toBe(true);
    expect(browserCostWire(fixture.value)).toEqual(fixture.value);
    if (fixture.type === "ApiEvent") {
      expect(fixture.frame).toBe(`id: ${fixture.value.id}\nevent: ${fixture.value.type}\ndata: ${JSON.stringify(fixture.value)}\n\n`);
    }
  });

  it("requires exactly one explicit supported browser mode on composer submissions only", () => {
    const shared = byName("composer-shared").value;
    const { browserMode: _mode, ...off } = shared;
    expect(validate("ApiComposerSubmission", off)).toBe(false);
    expect(validate("ApiComposerSubmission", { ...shared, browserMode: "yes" })).toBe(false);
    expect(validate("ApiComposerSubmission", { ...shared, dispatchId: "unexpected" })).toBe(false);
    expect(validate("ApiStartSubmission", shared)).toBe(false);
    expect(validate("ApiStartSubmission", off)).toBe(true);
  });

  it("keeps agent-started access additive, composer-only and exact", () => {
    const entry = byName("composer-agent-entry").value;
    const { agentEntry: _entry, ...old } = entry;
    expect(validate("ApiComposerSubmission", old)).toBe(true);
    expect(validate("ApiComposerSubmission", { ...entry, agentEntry: { browser: "yes" } })).toBe(false);
    expect(validate("ApiComposerSubmission", { ...entry, agentEntry: { browser: "shared" } })).toBe(false);
    expect(validate("ApiComposerSubmission", { ...entry, agentEntry: { computer: "auto", grant: true } })).toBe(false);
    expect(validate("ApiComposerSubmission", { ...entry, agentEntry: true })).toBe(false);
    expect(validate("ApiStartSubmission", entry)).toBe(false);
    expect(validate("ApiLiveInput", { text: "Steer.", agentEntry: { computer: "auto" } })).toBe(false);
    const stop = byName("agent-access-stop").value;
    const browserOff = byName("agent-access-browser-off").value;
    expect(validate("ApiAgentAccessStop", browserOff)).toBe(true);
    expect(validate("ApiAgentAccessStop", { ...browserOff, turnId: stop.turnId })).toBe(false);
    expect(validate("ApiAgentAccessStop", { capability: "computer", off: true })).toBe(false);
    expect(validate("ApiAgentAccessStop", { capability: "browser", off: false })).toBe(false);
    expect(validate("ApiAgentAccessStop", { capability: "browser" })).toBe(false);
    expect(validate("ApiAgentAccessStop", { ...stop, capability: "chrome" })).toBe(false);
    expect(validate("ApiAgentAccessStop", { turnId: stop.turnId })).toBe(false);
    expect(validate("ApiAgentAccessStop", { ...stop, all: true })).toBe(false);
    const { thread } = byName("agent-access-thread").value;
    expect(validate("ApiThread", { thread: { ...thread, agentAccess: { ...thread.agentAccess, revision: "7" } } })).toBe(false);
    expect(validate("ApiThread", { thread: { ...thread, agentAccess: { ...thread.agentAccess, computer: { state: "active", origin: "user" } } } })).toBe(false);
    expect(validate("ApiThread", { thread: { ...thread, agentAccess: { ...thread.agentAccess, browser: { state: "stopped", origin: "agent" } } } })).toBe(false);
    const { agentAccess: _access, ...plain } = thread;
    expect(validate("ApiThread", { thread: plain })).toBe(true);
    const { agent } = byName("agent-entry-agent").value;
    expect(validate("ApiAgent", { agent: { ...agent, agentEntry: { version: 2 } } })).toBe(false);
    const { agentEntry: _agentEntry, ...older } = agent;
    expect(validate("ApiAgent", { agent: older })).toBe(true);
    const stopRoute = manifest.routes.find((route) => route.path === "/api/v1/threads/:id/agent-access/stop");
    expect(stopRoute).toMatchObject({ method: "POST", originPolicy: "exact", requiresOriginHeader: true, successStatus: [200] });
  });

  it("covers every message role, rendered part kind and SSE event name", () => {
    const messages = byName("message-page").value.messages;
    expect(new Set(messages.map((message) => message.role))).toEqual(new Set(["user", "assistant", "system"]));
    expect(new Set(messages.flatMap((message) => message.parts.map((part) => part.type))))
      .toEqual(new Set(discriminators(schema.definitions.WebMessagePart)));
    expect(new Set(fixtures.filter((fixture) => fixture.type === "ApiEvent").map((fixture) => fixture.value.type)))
      .toEqual(new Set(discriminators(schema.definitions.WebTypedEvent)));
  });

  it("keeps exported delta vectors identical to the shared conformance corpus", async () => {
    const { MESSAGE_DELTA_VECTORS } = await import("../../webapp/src/test/message-delta-vectors.ts");
    expect(JSON.parse(read("../../schema/message-delta-vectors.v1.json"))).toEqual(MESSAGE_DELTA_VECTORS);
    expect(byName("message-delta-vectors").value).toEqual(MESSAGE_DELTA_VECTORS);
  });

  it("rejects wrong event payloads, missing required payloads and unsupported versions", () => {
    const event = byName("event-message.delta").value;
    expect(validate("ApiEvent", { ...event, payload: { messageId: "example" } })).toBe(false);
    const { payload: _payload, ...without } = event;
    expect(validate("ApiEvent", without)).toBe(false);
    expect(validate("ApiEvent", { ...event, version: 2 })).toBe(false);
    expect(validate("ApiEvent", { ...event, type: "future.event" })).toBe(false);
    expect(validate("ApiEvent", { ...event, type: "message.changed", payload: { messageId: "example", updatedAt: event.at, deltaDeclined: true } })).toBe(false);
    expect(validate("ApiEvent", { ...event, type: "agents.changed", payload: undefined })).toBe(true);
  });

  it("models wire cost markers, required nulls and opaque JSON without inventing types", () => {
    expect(validate("ApiCompaction", { ...byName("compaction").value, accounting: "not accounting" })).toBe(false);
    const { project } = byName("project").value;
    expect(project.monthUsd).toBeUndefined();
    expect(project.monthCostUnknown).toBe(true);
    expect(validate("ApiProject", { project: { ...project, monthUsd: null } })).toBe(false);
    const detail = byName("thread-detail").value;
    expect(validate("ApiThreadDetail", { ...detail, thread: { ...detail.thread, projectId: undefined } })).toBe(false);
    const tool = { type: "tool-call", toolCallId: "example", toolName: "Example", status: "complete", result: { arbitrary: [null, false, 1, "text"] } };
    expect(validate("ApiToolCall", { part: tool })).toBe(true);
  });

  it("matches every server registration and origin policy, in both directions", () => {
    expect(() => assertRouteCoverage(server, manifest.routes)).not.toThrow();
    expect(manifest.routes.length).toBe(discoverRoutes(server).length);
    expect(manifest.routes.find((route) => route.path === "/api/v1/mcp-app-proxy")?.responseType).toBe("Html");
    for (const route of manifest.routes) {
      expect(route.requiresClaimedOrigin).toBe(route.originPolicy !== "host");
      for (const type of [route.requestType, route.responseType, route.queryType].filter(Boolean)) {
        if (!["Binary", "NoBody", "Html"].includes(type)) expect(schema.definitions[type]).toBeDefined();
      }
    }
  });

  it("fails on added, removed, duplicate, dynamic and origin-changed routes", () => {
    expect(() => assertRouteCoverage(`${server}\napp.get('/api/v1/unlisted', (_req, res) => res.json({}));`, manifest.routes)).toThrow(/missing=GET \/api\/v1\/unlisted/);
    expect(() => assertRouteCoverage(server.replace('app.get("/api/v1/bootstrap"', 'app.get("/excluded-bootstrap"'), manifest.routes)).toThrow(/extra=GET \/api\/v1\/bootstrap/);
    expect(() => assertRouteCoverage(server, [...manifest.routes, manifest.routes[0]])).toThrow(/Duplicate manifest/);
    expect(() => assertRouteCoverage(`${server}\napp.post(newRoute, handler);`, manifest.routes)).toThrow(/dynamic route/);
    expect(() => assertRouteCoverage(`${server}\napp.route('/api/v1/unlisted').get(handler);`, manifest.routes)).toThrow(/app.route/);
    expect(() => assertRouteCoverage(server.replace('app.get("/api/v1/bootstrap", (req, res, next) => {', 'app.get("/api/v1/bootstrap", (req, res, next) => { exactRequestOrigin(req);'), manifest.routes)).toThrow(/origin=GET \/api\/v1\/bootstrap/);
  });
});

it("binds capability route expansion to the actual non-shadowed imported registrar", () => {
  for (const source of [
    "function registerCapabilityActionRoutes() {} registerCapabilityActionRoutes(app);",
    'import { registerCapabilityActionRoutes } from "./other.js"; registerCapabilityActionRoutes(app);',
    'import { registerCapabilityActionRoutes } from "./capability-action-routes.js"; function local(registerCapabilityActionRoutes) { registerCapabilityActionRoutes(app); }',
    'import type { registerCapabilityActionRoutes } from "./capability-action-routes.js"; registerCapabilityActionRoutes(app);',
  ]) expect(discoverRoutes(source)).toEqual([]);
  expect(discoverRoutes('import { registerCapabilityActionRoutes as register } from "./capability-action-routes.js"; register(app);')).toHaveLength(3);
});

it("pins secret-free history and partial analytics wire fixtures", () => {
  const history = byName("provider-usage-history").value;
  expect(validate("ApiProviderUsageHistory", history)).toBe(true);
  expect(validate("ApiProviderUsageHistory", { ...history, fingerprint: "fictional-private" })).toBe(false);
  expect(validate("ApiProviderUsageHistory", { ...history, providers: [{ ...history.providers[0], accountId: "fictional-private" }] })).toBe(false);
  const analytics = byName("usage-analytics").value;
  expect(analytics.total.costUnknown).toBe(true); expect(analytics.total.costUsd).toBeUndefined(); expect(analytics.total.knownCostUsd).toBe(0.25);
  expect(validate("ApiUsageAnalytics", analytics)).toBe(true);
  expect(validate("ApiUsageAnalytics", { ...analytics, prompt: "fictional private text" })).toBe(false);
});

it("pins agent settings DTOs and the exact-origin registrar", () => {
  const save = byName("agent-settings-save-input").value;
  expect(validate("ApiAgentSettingsSaveInput", { ...save, restart: false })).toBe(false);
  const preview = byName("agent-settings-preview-input").value;
  expect(validate("ApiAgentSettingsPreviewInput", { ...preview, intent: { kind: "edit", edits: [{ kind: "set", field: "runtime.session.root", value: "fictional" }] } })).toBe(false);
  const routes = discoverRoutes('import { registerAgentSettingsRoutes as register } from "./agent-settings-routes.js"; register(app);');
  expect(routes.map(({ method, path }) => `${method} ${path.replace("/api/v1/agents/:id/agent-settings", "")}`).sort()).toEqual([
    "GET ", "GET /eligibility", "GET /local-providers", "GET /operations", "GET /operations/:operationId", "GET /v2/:group",
    "POST /operations/:operationId/restore", "POST /operations/:operationId/restore-preview", "POST /preview", "POST /save", "POST /save-and-restart",
    "POST /v2/antigravity-models", "POST /v2/operations/:operationId/restore", "POST /v2/operations/:operationId/restore-preview", "POST /v2/preview", "POST /v2/save", "POST /v2/save-and-restart",
  ]);
  expect(validate("ApiSettingsV2SaveInput", save)).toBe(false);
  expect(validate("ApiAgentSettingsSaveInput", byName("settings-v2-save").value)).toBe(false);
  const restore = byName("settings-v2-restore-review").value;
  expect(validate("ApiManagedSettingsV2RestoreReview", { ...restore, effects: [{ code: "fictional-invented-effect" }] })).toBe(false);
  expect(validate("ApiManagedSettingsV2RestoreReview", { ...restore, effects: [{ code: "ollama-credential-required", strict: "true" }] })).toBe(false);
  const registrar = readFileSync(new URL("../agent-settings-routes.ts", import.meta.url), "utf8");
  for (const { path } of routes.filter((route) => route.path.includes("/v2/"))) {
    const offset = registrar.indexOf(path);
    expect(offset).toBeGreaterThanOrEqual(0);
    expect(offset).toBeLessThan(registrar.indexOf("app.use(path, (_req, res)"));
  }
  expect(routes.every((route) => route.originPolicy === "exact")).toBe(true);
  expect(discoverRoutes('import { registerAgentSettingsRoutes } from "./other.js"; registerAgentSettingsRoutes(app);')).toEqual([]);
});


it("pins the web/provider v2 group contract and guards against schema self-references", () => {
  const provider = byName("settings-v2-providers").value;
  expect(provider.fields.find(({ id }) => id === "providers").saved.value[0]).toMatchObject({ opaque: true, models: [{ opaque: true }] });
  expect(validate("ApiSettingsV2Snapshot", { ...provider, group: "fictional" })).toBe(false);
  expect(validate("ApiSettingsV2Snapshot", { ...provider, fields: provider.fields.map((field) => field.id === "providers"
    ? { ...field, saved: { state: "value", value: [{ ...field.saved.value[0], apiKey: "fictional" }] } } : field) })).toBe(false);
  const route = manifest.routes.find(({ path }) => path === "/api/v1/agents/:id/agent-settings/v2/:group");
  expect(route).toMatchObject({ method: "GET", originPolicy: "exact", responseType: "ApiSettingsV2Snapshot" });
  for (const [name, definition] of Object.entries(schema.definitions)) {
    expect(definition.$ref, name).not.toBe(`#/definitions/${encodeURIComponent(name)}`);
    expect(definition.$ref, name).not.toBe(`#/definitions/${name}`);
  }
});
