import { probes } from "./settings-probe-recorder.js";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseSettingsV2Preview, parseSettingsV2Snapshot, type SettingsV2Edit, type SettingsV2Group, type SettingsV2Intent, type SettingsV2Preview, type SettingsV2Row, type SettingsV2RowEdit } from "@mono-agent/channel-operator";
import { resolveConfiguredProviders, resolveJsonMonoAgentConfig } from "@mono-agent/config";
import type { NotifyDestination, SettingsJson } from "@mono-agent/contracts";
import { buildProviderModelCatalog } from "../providers/provider-model-catalog.js";
import { configuredRuntimeModels } from "../composition/runtime-routes.js";
import { effectiveSandboxBoundary } from "../service/sandbox/effective-sandbox.js";
import { createAgentSettingsService } from "../setup/agent-settings.js";
import { evaluateSettingsInverse } from "../setup/agent-settings-v2-policy.js";
import { expandedSettingsRegistry } from "../setup/agent-settings-v2-registry.js";
import { trustedTestScratch } from "./trusted-test-scratch.js";

// Effort admission, observable: a fictional pair where only Sol advertises some levels.
const capability = vi.hoisted(() => ({ sol: undefined as readonly string[] | undefined }));
vi.mock("../providers/model-effort-capabilities.js", async (original) => {
  const actual = await original<typeof import("../providers/model-effort-capabilities.js")>();
  return { ...actual, resolveAdvertisedModelEffort: (...args: Parameters<typeof actual.resolveAdvertisedModelEffort>) =>
    capability.sol !== undefined ? { reasoning: true, reasoningMode: "effort", effortLevels: JSON.stringify(args[0]).includes("sol") ? [...capability.sol] : ["low"] } as ReturnType<typeof actual.resolveAdvertisedModelEffort>
      : actual.resolveAdvertisedModelEffort(...args) };
});
// The count's loader check, observable: a test may change the folder after the projection read it.
const capture = vi.hoisted(() => ({ before: undefined as (() => Promise<void>) | undefined }));
vi.mock("../setup/settings-trigger-inputs.js", async (original) => {
  const actual = await original<typeof import("../setup/settings-trigger-inputs.js")>();
  return { ...actual, captureWebhookStartupInput: async (...args: Parameters<typeof actual.captureWebhookStartupInput>) => {
    const before = capture.before; capture.before = undefined;
    await before?.();
    return actual.captureWebhookStartupInput(...args);
  } };
});
const roots: string[] = [];
afterEach(async () => { capability.sol = undefined; await Promise.all(roots.splice(0).map((cwd) => rm(cwd, { force: true, recursive: true }))); });

const model = "openai-codex:gpt-6.1-terra";
const harbor = { name: "harbor-intake", path: "/hooks/harbor", prompt: "Sort the Harbor report for Morgan." };
const grove = { name: "grove-alerts", path: "/hooks/grove", mode: "async" };
const chat = "telegram:-1001234500011";
const GROUPS: readonly SettingsV2Group[] = ["telegram", "slack", "webhook", "openai-api", "cron", "webhook-endpoints"];
const folderEndpoint = (path: string, extra = "") => `---\npath: ${path}\n${extra}---\nTriage the Grove alert.`;

interface Options {
  readonly webhook?: SettingsJson;
  readonly env?: Record<string, string>;
  readonly folder?: Readonly<Record<string, string>>;
  readonly folderName?: string;
  readonly destinations?: readonly NotifyDestination[];
  /** The saved environment the next start reads; the fixture's `env` is this process's own. */
  readonly durable?: "unreadable" | Record<string, string>;
  readonly config?: SettingsJson;
}
async function fixture(options: Options = {}) {
  const cwd = trustedTestScratch(".worklab-b3b2b-"); roots.push(cwd);
  const configPath = join(cwd, "mono-agent.config.json");
  const config = { runtime: { model }, context: { identityPath: "IDENTITY.md" }, ...options.config, webhook: { enabled: true, ...options.webhook } };
  await writeFile(configPath, `${JSON.stringify(config)}\n`, { mode: 0o600 });
  await writeFile(join(cwd, "IDENTITY.md"), "# Atlas\n", { mode: 0o600 });
  if (options.folder) {
    const dir = options.folderName ?? options.env?.MONO_AGENT_WEBHOOK_DIR ?? "webhook";
    await mkdir(join(cwd, dir), { mode: 0o700 });
    for (const [name, text] of Object.entries(options.folder)) await writeFile(join(cwd, dir, name), text, { mode: 0o600 });
  }
  const loaded = resolveJsonMonoAgentConfig({ cwd, json: config as SettingsJson });
  const catalog = buildProviderModelCatalog({ configuredRoutes: configuredRuntimeModels(loaded.runtime), providers: resolveConfiguredProviders(loaded).entries });
  const env: Record<string, string> = { HOME: cwd, PATH: cwd, ...options.env };
  const readNotifyDestinations = vi.fn(async () => options.destinations ?? [{ conversationId: chat, channelId: "telegram", fromAllowlist: true }]);
  const service = createAgentSettingsService({ cwd, configPath, env, loaded, catalog, provenance: async () => "Fixture", routeInputsKnown: true, readNotifyDestinations,
    ...(options.durable === "unreadable" ? { readDurableEnvironment: async () => { throw new Error("fictional unreadable dotenv"); } }
      : options.durable === undefined ? {} : { readDurableEnvironment: async () => ({ env: { HOME: cwd, PATH: cwd, ...options.durable as Record<string, string> }, fingerprint: "fixture-durable" }) }),
    log: vi.fn(), policy: { desktopHome: cwd, desktopSupported: false, getuid: () => process.getuid!(),
      sandboxBoundary: async (config) => effectiveSandboxBoundary({ config, posture: { kind: "inactive", suppressSyntheticSandbox: false, retainedRoots: false, requiresPiNative: false, unsafeAllowUnprotectedState: false }, protectedRoots: [], registeredRootCount: 0 }) } });
  const read = async () => parseSettingsV2Snapshot(await service.v2.read("webhook-endpoints"));
  const review = async (intent: SettingsV2Intent, groups: readonly SettingsV2Group[] | undefined = GROUPS) => {
    const { version, process, revision } = await read();
    return parseSettingsV2Preview(await service.v2.preview({ version, process, revision, intent, ...(groups === undefined ? {} : { groups }) }));
  };
  const endpoints = async (rows: readonly SettingsV2RowEdit[], groups?: readonly SettingsV2Group[]) =>
    review({ kind: "edit", basic: [], edits: [{ kind: "rows", field: "webhook.endpoints", rows } satisfies SettingsV2Edit] }, groups);
  const saved = async () => {
    const field = (await read()).fields.find(({ id }) => id === "webhook.endpoints")!;
    return field.saved.state === "value" ? field.saved.value as readonly SettingsV2Row[] : [];
  };
  const save = async (plan: SettingsV2Preview) => {
    if (plan.kind !== "ready") throw new Error(`Not ready: ${JSON.stringify(plan.issues)}`);
    return service.v2.save({ version: 2, process: plan.process, receipt: plan.receipt, confirmed: true });
  };
  const file = async () => JSON.parse(await readFile(configPath, "utf8")) as SettingsJson;
  return { cwd, configPath, env, service, read, review, endpoints, saved, save, file };
}
const keep = (rows: readonly SettingsV2Row[]) => rows.map(({ handle }) => ({ handle, cells: {} }));
const ready = { kind: "ready" } as const;
const refused = (code: string, extra: object = {}) => ({ kind: "blocked", issues: [{ code, field: "webhook.endpoints", ...extra }] });

describe("Webhook endpoints in Capabilities", () => {
  it("projects sources, the listener default and loaded destinations without reading prompts", async () => {
    const f = await fixture({ webhook: { defaultMode: "async", endpoints: [harbor, { name: "grove-pattern", path: "/grove/:id" }] },
      folder: { "atlas-relay.md": folderEndpoint("/hooks/atlas", "mode: sync\n") } });
    const snapshot = await f.read();
    const [first, second] = await f.saved();
    expect(first).toMatchObject({ cells: { name: "harbor-intake", path: "/hooks/harbor", prompt: { bytes: Buffer.byteLength(harbor.prompt) } } });
    expect(first!.pattern).toBeUndefined();
    expect(second).toMatchObject({ pattern: true, cells: { path: "/grove/:id" } });
    expect(snapshot.endpoints).toEqual({ list: "config", defaultMode: "async",
      rows: [{ source: "folder", name: "atlas-relay", path: "/hooks/atlas", enabled: true, mode: "sync", file: "webhook/atlas-relay.md" }],
      destinations: [{ value: chat, label: "Telegram · -1001234500011" }, { value: "web:new", label: "New web conversation" }],
      inherited: { value: chat, label: "Telegram · -1001234500011" } });
    expect(JSON.stringify(snapshot)).not.toMatch(/Morgan|Triage the Grove/u);
    expect(f.service.v2.groups).toContain("webhook-endpoints");
  });

  it("shows the built-in endpoint while nothing defines one, and counts only what the loader accepts", async () => {
    const none = await fixture();
    expect((await none.read()).endpoints).toEqual({ list: "none", defaultMode: "sync", rows: [{ source: "builtin", name: "default", path: "/webhook/invoke", enabled: true, mode: "sync" }],
      destinations: expect.any(Array), inherited: expect.any(Object) });
    const empty = await fixture({ webhook: { endpoints: [] } });
    expect((await empty.read()).endpoints).toMatchObject({ list: "config", rows: [{ source: "builtin" }] });
    expect((await empty.read()).endpoints).not.toHaveProperty("partial");
    // A folder endpoint replaces it.
    const folder = await fixture({ folder: { "grove-alerts.md": folderEndpoint("/hooks/grove") } });
    expect((await folder.read()).endpoints?.rows).toEqual([{ source: "folder", name: "grove-alerts", path: "/hooks/grove", enabled: true, mode: "sync", file: "webhook/grove-alerts.md" }]);
    // An unreadable saved environment, a name shared across sources, or a folder that changed between reads: no count.
    expect((await (await fixture({ webhook: { endpoints: [harbor] }, durable: "unreadable" })).read()).endpoints).toMatchObject({ partial: true });
    expect((await (await fixture({ webhook: { endpoints: [{ ...harbor, name: "grove-alerts" }] }, folder: { "grove-alerts.md": folderEndpoint("/hooks/grove") } })).read()).endpoints)
      .toMatchObject({ partial: true });
    const moving = await fixture({ webhook: { endpoints: [harbor] }, folder: { "grove-alerts.md": folderEndpoint("/hooks/grove") } });
    expect((await moving.read()).endpoints).not.toHaveProperty("partial");
    capture.before = () => writeFile(join(moving.cwd, "webhook", "atlas-relay.md"), folderEndpoint("/hooks/atlas"), { mode: 0o600 });
    expect((await moving.read()).endpoints).toMatchObject({ rows: [{ name: "grove-alerts" }], partial: true });
    expect(capture.before).toBeUndefined();
    expect((await moving.read()).endpoints).toMatchObject({ rows: [{ name: "atlas-relay" }, { name: "grove-alerts" }] });
    expect((await moving.read()).endpoints).not.toHaveProperty("partial");
  });

  it("keeps the environment list in charge: config rows stay but are read-only", async () => {
    const env = { MONO_AGENT_WEBHOOK_ENDPOINTS_JSON: JSON.stringify([{ name: "atlas-relay", path: "/hooks/atlas", prompt: "Relay for Atlas." }]) };
    const f = await fixture({ webhook: { endpoints: [harbor] }, env });
    const snapshot = await f.read();
    expect(snapshot.fields.find(({ id }) => id === "webhook.endpoints")).toMatchObject({ environment: "MONO_AGENT_WEBHOOK_ENDPOINTS_JSON", unavailable: { code: "environment" },
      saved: { state: "value", value: [{ cells: { name: "harbor-intake" } }] } });
    expect(snapshot.endpoints).toMatchObject({ list: "environment", rows: [{ source: "environment", name: "atlas-relay", path: "/hooks/atlas" }] });
    expect(JSON.stringify(snapshot)).not.toContain("Relay for Atlas");
    expect(await f.endpoints([...keep(await f.saved()), { cells: { ...grove } }])).toMatchObject(refused("environment"));
  });

  it("refuses list edits when the environment the next start reads cannot be verified", async () => {
    const f = await fixture({ webhook: { endpoints: [harbor] }, durable: "unreadable" });
    expect((await f.read()).fields.find(({ id }) => id === "webhook.endpoints")).toMatchObject({ unavailable: { code: "durable-env-unavailable" } });
    expect(await f.endpoints([...keep(await f.saved()), { cells: grove }])).toMatchObject(refused("durable-env-unavailable"));
  });

  it("shows the older single-endpoint fields as one locked row and refuses list rows while they are in effect", async () => {
    const f = await fixture({ webhook: { path: "/hooks/legacy", prompt: "Legacy Harbor relay." } });
    const snapshot = await f.read();
    expect(snapshot.fields.find(({ id }) => id === "webhook.endpoints")).toMatchObject({ saved: { state: "unset" }, unavailable: { code: "endpoint-legacy" } });
    expect(snapshot.endpoints).toMatchObject({ list: "legacy", rows: [{ source: "legacy", name: "default", path: "/hooks/legacy", enabled: true }] });
    expect(await f.endpoints([{ cells: harbor }])).toMatchObject(refused("endpoint-legacy"));
  });

  it("never authors an empty list: removing the last endpoint brings back the built-in one, never older fields", async () => {
    const f = await fixture({ webhook: { endpoints: [harbor] } });
    const removed = await f.endpoints([]);
    expect(removed).toMatchObject({ ...ready, effects: [{ code: "builtin-endpoint-changed", channel: "webhook-endpoints", builtin: "returns" }] });
    await f.save(removed);
    expect((await f.file()).webhook).toEqual({ enabled: true });
    expect((await f.read()).endpoints?.rows).toMatchObject([{ source: "builtin" }]);
    const revealing = await fixture({ webhook: { endpoints: [harbor], path: "/hooks/legacy", prompt: "Legacy relay." } });
    expect(await revealing.endpoints([])).toMatchObject(refused("endpoint-legacy-revealed"));
    // An explicit [] already in the file is kept on unrelated edits.
    const empty = await fixture({ webhook: { endpoints: [], path: "/hooks/legacy" } });
    await empty.save(await empty.review({ kind: "edit", basic: [{ kind: "set", field: "agent.name", value: "Atlas" }], edits: [] }));
    expect((await empty.file()).webhook).toEqual({ enabled: true, endpoints: [], path: "/hooks/legacy" });
  });

  it("fixes the name, keeps new paths literal and refuses duplicates even when disabled or in the folder", async () => {
    const f = await fixture({ webhook: { endpoints: [harbor, { ...grove, enabled: false }] }, folder: { "atlas-relay.md": folderEndpoint("/hooks/atlas") } });
    const rows = await f.saved();
    expect(await f.endpoints([{ handle: rows[0]!.handle, cells: { name: "renamed" } }, ...keep(rows.slice(1))])).toMatchObject(refused("invalid-value"));
    expect(await f.endpoints([...keep(rows), { cells: { name: "grove-alerts", path: "/hooks/other", enabled: false } }])).toMatchObject(refused("duplicate-endpoint"));
    expect(await f.endpoints([...keep(rows), { cells: { name: "atlas-relay", path: "/hooks/other" } }])).toMatchObject(refused("duplicate-endpoint"));
    // Paths are compared as the listener routes them: case-folded, trailing slash ignored.
    expect(await f.endpoints([...keep(rows), { cells: { name: "harbor-copy", path: "/Hooks/Harbor" } }])).toMatchObject(refused("duplicate-endpoint"));
    expect(await f.endpoints([...keep(rows), { cells: { name: "grove-copy", path: "/HOOKS/grove" } }])).toMatchObject(refused("duplicate-endpoint"));
    expect(await f.endpoints([...keep(rows), { cells: { name: "atlas-copy", path: "/hooks/ATLAS" } }])).toMatchObject(refused("duplicate-endpoint"));
    for (const path of ["/hooks/:id", "/hooks/*rest", "/hooks/new/", " /hooks/new", "/hooks//new", "/hooks/a b"]) {
      expect(await f.endpoints([...keep(rows), { cells: { name: "harbor-new", path } }]), path).toMatchObject(refused("endpoint-path-pattern"));
    }
    expect(await f.endpoints([{ handle: rows[0]!.handle, cells: { path: "/hooks/{x}" } }, ...keep(rows.slice(1))])).toMatchObject(refused("endpoint-path-pattern"));
    expect(await f.endpoints([...keep(rows), { cells: { name: "harbor new", path: "/hooks/new" } }])).toMatchObject(refused("invalid-value"));
    expect(await f.endpoints([...keep(rows), { cells: { name: "harbor-new", path: "relative" } }])).toMatchObject(refused("invalid-value"));
    expect(await f.endpoints([...keep(rows), { cells: { name: "harbor-new", path: "/hooks/new", model: "openai-codex:not-a-model" } }])).toMatchObject(refused("model-unavailable"));
    const added = await f.endpoints([...keep(rows), { cells: { name: "harbor-new", path: "/hooks/harbor-new", mode: "async", model, effort: "high", maxRunMs: 0 } }]);
    expect(added).toMatchObject(ready);
    await f.save(added);
    expect((await f.file()).webhook).toEqual({ enabled: true, endpoints: [harbor, { ...grove, enabled: false }, { name: "harbor-new", path: "/hooks/harbor-new", mode: "async", model, effort: "high", maxRunMs: 0 }] });
  });

  it("keeps a saved pattern path as written and refuses a new path a pattern or status route may reach", async () => {
    const f = await fixture({ webhook: { endpoints: [harbor, { name: "grove-pattern", path: "/grove/:id" }] }, folder: { "atlas-any.md": folderEndpoint("/atlas/*rest") } });
    const rows = await f.saved();
    // Locked: no edit, no Remove. Other rows stay editable.
    expect(await f.endpoints([keep(rows)[0]!, { handle: rows[1]!.handle, cells: { mode: "async" } }])).toMatchObject(refused("endpoint-path-pattern"));
    expect(await f.endpoints([keep(rows)[0]!])).toMatchObject(refused("endpoint-path-pattern"));
    expect(await f.endpoints([{ handle: rows[0]!.handle, cells: { mode: "async" } }, keep(rows)[1]!])).toMatchObject(ready);
    expect(await f.endpoints([...keep(rows), { cells: { name: "grove-new", path: "/Grove/new" } }])).toMatchObject(refused("endpoint-path-overlap"));
    expect(await f.endpoints([...keep(rows), { cells: { name: "atlas-new", path: "/atlas/x/y" } }])).toMatchObject(refused("endpoint-path-overlap"));
    // The listener answers request status at <folder>/requests/<id>.
    expect(await f.endpoints([...keep(rows), { cells: { name: "status-like", path: "/hooks/requests/abc" } }])).toMatchObject(refused("endpoint-path-overlap"));
    expect(await f.endpoints([...keep(rows), { cells: { name: "harbor-two", path: "/hooks/harbor-two" } }])).toMatchObject(ready);
    // Two saved paths that differ only in case load today: unrelated edits are never refused for them.
    const cased = await fixture({ webhook: { endpoints: [harbor, { name: "harbor-upper", path: "/Hooks/Harbor" }] } });
    const [a, b] = await cased.saved();
    expect(await cased.endpoints([{ handle: a!.handle, cells: { mode: "async" } }, keep([b!])[0]!])).toMatchObject(ready);
  });

  it("keeps a derived name fixed on an endpoint saved without one", async () => {
    const f = await fixture({ webhook: { endpoints: [{ path: "/hooks/harbor" }] } });
    const [row] = await f.saved();
    expect(await f.endpoints([{ handle: row!.handle, cells: { path: "/inbound/harbor" } }])).toMatchObject(ready);
    expect(await f.endpoints([{ handle: row!.handle, cells: { path: "/hooks/grove" } }])).toMatchObject(refused("invalid-value"));
  });

  it("keeps settings the console does not know on an endpoint, and refuses any edit that would drop one", async () => {
    const f = await fixture({ webhook: { endpoints: [{ ...harbor, secretHeader: "X-Fictional" }, grove] } });
    const [a, b] = await f.saved();
    expect(await f.endpoints([keep([b!])[0]!])).toMatchObject(refused("endpoint-unknown-setting", { key: "secretHeader" }));
    expect(await f.review({ kind: "edit", basic: [], edits: [{ kind: "unset", field: "webhook.endpoints" }] })).toMatchObject(refused("endpoint-unknown-setting", { key: "secretHeader" }));
    // A retained edit keeps the key; the agent's own loader then decides, and the review never shows the value.
    const plan = await f.endpoints([{ handle: a!.handle, cells: { mode: "async" } }, keep([b!])[0]!]);
    expect(plan).toMatchObject({ kind: "blocked", issues: [{ code: "candidate-invalid" }] });
    expect(JSON.stringify(plan)).not.toContain("X-Fictional");
    const registry = expandedSettingsRegistry((scope, value) => createHash("sha256").update(`${scope}:${value}`).digest("hex"));
    const json = { webhook: { endpoints: [{ ...harbor, secretHeader: "X-Fictional" }, grove] } } as SettingsJson;
    const value = registry.value("webhook.endpoints", json, "rev");
    const [first, second] = value.state === "value" ? (value.value as readonly SettingsV2Row[]).map(({ handle }) => handle) : [];
    const loaded = resolveJsonMonoAgentConfig({ cwd: f.cwd, json: { runtime: { model }, context: { identityPath: "IDENTITY.md" } } as SettingsJson });
    const evaluate = (edit: SettingsV2Edit) => registry.evaluate(json, "rev", [edit], loaded, false);
    for (const cells of [{ mode: "async" }, { path: "/hooks/harbor-v2" }, { prompt: null }]) {
      const edited = evaluate({ kind: "rows", field: "webhook.endpoints", rows: [{ handle: first!, cells }, { handle: second!, cells: {} }] });
      expect(edited.issues, JSON.stringify(edited.issues)).toEqual([]);
      expect((edited.candidate.webhook as { endpoints: Record<string, unknown>[] }).endpoints[0]).toMatchObject({ secretHeader: "X-Fictional" });
    }
    const dropped = [{ code: "endpoint-unknown-setting", field: "webhook.endpoints", key: "secretHeader" }];
    expect(evaluate({ kind: "rows", field: "webhook.endpoints", rows: [{ handle: second!, cells: {} }] }).issues).toEqual(dropped);
    expect(evaluate({ kind: "unset", field: "webhook.endpoints" }).issues).toEqual(dropped);
    expect(evaluate({ kind: "rows", field: "webhook.endpoints", rows: [{ handle: first!, cells: {} }] }).issues).toEqual([]);
    // Removing the last row unsets the list; it never writes [].
    const last = registry.evaluate({ webhook: { endpoints: [harbor] } } as SettingsJson, "rev", [{ kind: "rows", field: "webhook.endpoints", rows: [] }], loaded, false);
    expect(last.patch).toEqual({ webhook: { endpoints: undefined } });
  });

  it("admits effort against the model each endpoint will use, including after a primary change", async () => {
    const f = await fixture({ webhook: { endpoints: [harbor] }, folder: { "grove-alerts.md": folderEndpoint("/hooks/grove", "effort: none\n") } });
    const rows = await f.saved();
    expect(await f.endpoints([...keep(rows), { cells: { name: "harbor-new", path: "/hooks/new", effort: "ultra" } }])).toMatchObject(refused("effort-unsupported"));
    expect(await f.endpoints([...keep(rows), { cells: { name: "harbor-new", path: "/hooks/new", model, effort: "ultra" } }])).toMatchObject(refused("effort-unsupported"));
    expect(await f.endpoints([...keep(rows), { cells: { name: "harbor-new", path: "/hooks/new", effort: "max" } }])).toMatchObject(ready);
    // A primary model that does not advertise `none` makes the folder endpoint's retained effort unsupported.
    capability.sol = ["low", "high"];
    const primary = await f.review({ kind: "edit", basic: [{ kind: "set", field: "runtime.model", value: "openai-codex:gpt-6.1-sol" }], edits: [] });
    expect(primary).toMatchObject(refused("effort-unsupported"));
    // An older console learns only that the candidate is invalid.
    expect(await f.review({ kind: "edit", basic: [{ kind: "set", field: "runtime.model", value: "openai-codex:gpt-6.1-sol" }], edits: [] }, ["telegram", "cron"]))
      .toMatchObject({ kind: "blocked", issues: [{ code: "candidate-invalid" }] });
    // Save checks again: a level withdrawn after Preview refuses it.
    capability.sol = ["low", "high", "none"];
    const allowed = await f.review({ kind: "edit", basic: [{ kind: "set", field: "runtime.model", value: "openai-codex:gpt-6.1-sol" }], edits: [] });
    expect(allowed).toMatchObject(ready);
    capability.sol = ["low", "high"];
    await expect(f.save(allowed)).rejects.toMatchObject({ code: "agent_settings_conflict" });
  });

  it("offers Off or an explicit listed destination; Inherited only while saved", async () => {
    const f = await fixture({ webhook: { endpoints: [{ ...harbor, notify: true }, grove] } });
    const [inherited, plain] = await f.saved();
    expect(await f.endpoints([{ handle: inherited!.handle, cells: { mode: "async" } }, keep([plain!])[0]!])).toMatchObject(ready);
    expect(await f.endpoints([keep([inherited!])[0]!, { handle: plain!.handle, cells: { notify: true } }])).toMatchObject(refused("destination-unavailable"));
    expect(await f.endpoints([keep([inherited!])[0]!, { handle: plain!.handle, cells: { notify: true, notifyConversationId: "telegram:-1009999999999" } }]))
      .toMatchObject(refused("destination-unavailable"));
    const chosen = await f.endpoints([{ handle: inherited!.handle, cells: { notifyConversationId: chat } }, { handle: plain!.handle, cells: { notify: true, notifyConversationId: "web:new" } }]);
    expect(chosen).toMatchObject({ ...ready, effects: [{ code: "notification-destination-changed", channel: "webhook-endpoints", count: 2, targets: [
      { name: "grove-alerts", before: { kind: "off" }, after: { kind: "chosen", label: "New web conversation" } },
      { name: "harbor-intake", before: { kind: "inherited" }, after: { kind: "chosen", label: "Telegram · -1001234500011" } }] }] });
  });

  it("emits parameterized effects only for effective changes", async () => {
    const f = await fixture({ webhook: { endpoints: [harbor, { ...grove, enabled: false }] } });
    const [a, b] = await f.saved();
    const plan = await f.endpoints([{ handle: a!.handle, cells: { path: "/hooks/harbor-v2", mode: "async", model, effort: "high" } }, { handle: b!.handle, cells: { enabled: true } },
      { cells: { name: "atlas-relay", path: "/hooks/atlas" } }]);
    expect(plan).toMatchObject({ ...ready, effects: [
      { code: "interaction-starts-run", channel: "webhook-endpoints", count: 2, names: ["atlas-relay", "grove-alerts"] },
      { code: "endpoint-path-changed", channel: "webhook-endpoints", count: 1, paths: [{ name: "harbor-intake", before: "/hooks/harbor", after: "/hooks/harbor-v2" }] },
      { code: "endpoint-mode-changed", channel: "webhook-endpoints", count: 1, modes: [{ name: "harbor-intake", before: "sync", after: "async" }] },
      { code: "trigger-route-changed", channel: "webhook-endpoints", count: 1, routes: [{ name: "harbor-intake", before: {}, after: { model, effort: "high" } }] },
      { code: "trigger-volume-changed", channel: "webhook-endpoints", volume: { before: 1, after: 3 } }] });
    // A case-only path change reaches the same route: not an effect.
    expect(await f.endpoints([{ handle: a!.handle, cells: { path: "/Hooks/Harbor" } }, keep([b!])[0]!])).toMatchObject({ ...ready, effects: [] });
    // Adding the first endpoint replaces the built-in one.
    const first = await fixture();
    expect(await first.endpoints([{ cells: harbor }])).toMatchObject({ ...ready, effects: [{ code: "builtin-endpoint-changed", channel: "webhook-endpoints", builtin: "replaced" },
      { code: "interaction-starts-run", channel: "webhook-endpoints", count: 1, names: ["harbor-intake"] }] });
    // While the listener is off nothing accepts requests: no effects.
    const off = await fixture({ webhook: { enabled: false } });
    expect(await off.endpoints([{ cells: harbor }])).toMatchObject({ ...ready, effects: [] });
  });

  it("validates both starts and names the one that would reject the endpoint list", async () => {
    // This shell binds another folder; a new endpoint collides with an endpoint only it loads.
    const f = await fixture({ webhook: { endpoints: [harbor] }, env: { MONO_AGENT_WEBHOOK_DIR: "shell-hooks" }, durable: {},
      folder: { "atlas-relay.md": folderEndpoint("/hooks/atlas") } });
    expect((await f.read()).endpoints).toMatchObject({ list: "config", runOnly: ["folder"], rows: [{ source: "folder", name: "atlas-relay", file: "shell-hooks/atlas-relay.md", runOnly: true }] });
    expect(await f.endpoints([...keep(await f.saved()), { cells: { name: "atlas-relay", path: "/hooks/other" } }]))
      .toMatchObject(refused("endpoint-start-rejected", { start: "shell", reason: "duplicate-endpoint" }));
    // A file only this shell's folder has, which its loader refuses: the shell start would reject the list.
    await writeFile(join(f.cwd, "shell-hooks", "broken.md"), "---\npath: relative\n---\nBroken", { mode: 0o600 });
    expect(await f.endpoints([...keep(await f.saved()), { cells: { name: "grove-new", path: "/hooks/grove-new" } }]))
      .toMatchObject(refused("endpoint-start-rejected", { start: "shell", reason: "invalid" }));
    // A managed folder that is not safe to read names the managed start.
    const unsafe = await fixture({ webhook: { endpoints: [harbor] }, env: { MONO_AGENT_WEBHOOK_DIR: "shell-hooks" }, durable: {}, folder: { "atlas-relay.md": folderEndpoint("/hooks/atlas") } });
    await mkdir(join(unsafe.cwd, "webhook"), { mode: 0o700 });
    await chmod(join(unsafe.cwd, "webhook"), 0o777);
    expect(await unsafe.endpoints([...keep(await unsafe.saved()), { cells: { name: "grove-new", path: "/hooks/grove-new" } }]))
      .toMatchObject(refused("unsafe-path", { start: "managed" }));
  });

  it("negotiates the group: older consoles never edit endpoints and get the generic disclosure for Undo", async () => {
    const f = await fixture({ webhook: { endpoints: [harbor] } });
    const plan = await f.endpoints([...keep(await f.saved()), { cells: { name: "atlas-relay", path: "/hooks/atlas" } }]);
    await f.save(plan);
    await expect(f.endpoints([], ["telegram", "webhook"])).rejects.toMatchObject({ code: "agent_settings_unsupported" });
    expect(await f.review({ kind: "undo" }, ["telegram", "webhook"])).toMatchObject({ ...ready, changes: [], effects: [{ code: "other-config-restored" }] });
    const undo = await f.review({ kind: "undo" });
    expect(undo).toMatchObject({ ...ready, changes: [{ field: "webhook.endpoints" }], effects: expect.arrayContaining([{ code: "trigger-volume-changed", channel: "webhook-endpoints", volume: { before: 2, after: 1 } }]) });
    await f.save(undo);
    expect((await f.file()).webhook).toEqual({ enabled: true, endpoints: [harbor] });
    // A change with no effect (a prompt) is still disclosed generically to an older console.
    const prompted = await fixture({ webhook: { endpoints: [harbor] } });
    const [only] = await prompted.saved();
    await prompted.save(await prompted.endpoints([{ handle: only!.handle, cells: { prompt: "Sort the Grove report." } }]));
    expect(await prompted.review({ kind: "undo" }, ["telegram", "webhook"])).toMatchObject({ ...ready, changes: [], effects: [{ code: "other-config-restored" }] });
    expect(await prompted.review({ kind: "undo" })).toMatchObject({ ...ready, changes: [{ field: "webhook.endpoints" }], effects: [] });
    // The same evaluator serves offline restore.
    const base = { runtime: { model }, context: { identityPath: "IDENTITY.md" } };
    const inverse = await evaluateSettingsInverse({ ...base, webhook: { enabled: true, endpoints: [harbor] } }, { ...base, webhook: { enabled: true } }, { cwd: f.cwd, configPath: f.configPath, env: f.env });
    expect(inverse).toMatchObject({ kind: "reviewed", effects: expect.arrayContaining([{ code: "builtin-endpoint-changed", channel: "webhook-endpoints", builtin: "returns" }]) });
  });

});

afterEach(() => { expect(probes).toEqual([]); });
