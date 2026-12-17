import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { parseSettingsV2Preview, parseSettingsV2Snapshot, type SettingsV2Edit, type SettingsV2Group, type SettingsV2Intent, type SettingsV2Preview } from "@mono-agent/channel-operator";
import { SUBAGENT_AGENT_DEFAULT } from "@mono-agent/contracts";
import { resolveConfiguredProviders, resolveJsonMonoAgentConfig } from "@mono-agent/config";
import { probes } from "./settings-probe-recorder.js";
import { trustedTestScratch } from "./trusted-test-scratch.js";
import { buildProviderModelCatalog } from "../providers/provider-model-catalog.js";
import { configuredRuntimeModels } from "../composition/runtime-routes.js";
import { inspectEffectiveSandboxBoundary } from "../service/sandbox/effective-sandbox.js";
import { loadProcessJobsSettings } from "../process-jobs/process-jobs-config.js";
import { createAgentSettingsService } from "../setup/agent-settings.js";
import { helpersInverseRefused, usesAntigravitySemantics, usesHelperSemantics, type LoadedBackground } from "../setup/settings-helpers.js";
import { loadedBackground } from "../host/app-controller-channels.js";

const roots: string[] = [];
afterEach(async () => {
  expect(probes.splice(0)).toEqual([]);
  await Promise.all(roots.splice(0).map((cwd) => rm(cwd, { force: true, recursive: true })));
});
const model = "openai-codex:gpt-6.1-terra";
const HELPERS: readonly SettingsV2Group[] = ["delegation", "tools", "sandbox", "helpers"];
const profile = (name: string, extra: Record<string, unknown> = {}) => ({ name, description: `${name} work.`, prompt: "Work carefully.", ...extra });

type Inspect = typeof inspectEffectiveSandboxBoundary;
async function fixture(extra: Record<string, unknown> = {}, loaded?: LoadedBackground, inspect: Inspect = inspectEffectiveSandboxBoundary, base: Record<string, unknown> = { tools: { allowedTools: ["*"] } }, policy: Record<string, unknown> = {}) {
  const cwd = trustedTestScratch(".helpers-settings-"); roots.push(cwd);
  const configPath = join(cwd, "mono-agent.config.json");
  const config = { runtime: { model }, context: { identityPath: "IDENTITY.md" }, ...base, ...extra };
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await writeFile(join(cwd, "IDENTITY.md"), "# Atlas\n", { mode: 0o600 });
  const resolved = resolveJsonMonoAgentConfig({ cwd, json: config });
  const catalog = buildProviderModelCatalog({ configuredRoutes: configuredRuntimeModels(resolved.runtime), providers: resolveConfiguredProviders(resolved).entries });
  const service = createAgentSettingsService({ cwd, configPath, env: { HOME: cwd, PATH: cwd }, loaded: resolved, catalog, provenance: async () => "Fixture", routeInputsKnown: true,
    ...(loaded === undefined ? {} : { readBackground: () => loaded }),
    log: vi.fn(), policy: { desktopHome: cwd, desktopSupported: false, getuid: () => process.getuid!(), sandboxBoundary: inspect, ...policy } });
  const review = async (intent: SettingsV2Intent, groups?: readonly SettingsV2Group[], antigravity = true, subagentAllModels = false, subagentAgentDefault = false) => {
    const { version, process, revision } = await service.v2.read("delegation");
    return parseSettingsV2Preview(await service.v2.preview({ version, process, revision, intent, ...(groups === undefined ? {} : { groups }) }, { antigravity, subagentAllModels, subagentAgentDefault }));
  };
  const edit = (edits: readonly SettingsV2Edit[], groups: readonly SettingsV2Group[] | undefined = HELPERS, antigravity = true) => review({ kind: "edit", basic: [], edits }, groups, antigravity);
  const save = async (plan: SettingsV2Preview) => {
    if (plan.kind !== "ready") throw new Error(`Not ready: ${JSON.stringify(plan.issues)}`);
    return service.v2.save({ version: 2, process: plan.process, receipt: plan.receipt, confirmed: true });
  };
  const file = async () => JSON.parse(await readFile(configPath, "utf8")) as Record<string, any>;
  const original = await readFile(configPath, "utf8");
  const text = () => readFile(configPath, "utf8");
  return { service, review, edit, save, file, cwd, original, text, configPath };
}

const objectForm = { enabled: true, models: [{ name: "fable", model }], definitions: { defaults: { model: "fable", allowedTools: ["Read", "Bash"] }, profiles: [profile("reviewer", { maxTurns: 30 })] } };

it("projects saved and loaded background facts separately, without paths or probes", async () => {
  const f = await fixture({ processJobs: { enabled: true, maxActivePerConversation: 6, maxRuntimeMs: 1_800_000 } }, { state: "off", enabled: false, maxActivePerConversation: 4, maxConcurrent: 8, unprotectedState: false });
  const helpers = parseSettingsV2Snapshot(await f.service.v2.read("helpers", { helpers: true }));
  expect(helpers.background).toEqual({
    support: "supported",
    saved: { enabled: true, maxActivePerConversation: 6, maxConcurrent: 8, unprotectedState: false, maxRuntimeMs: 1_800_000, maxQueued: 8, maxQueueAgeMs: 300_000, maxChainDepth: 4 },
    protection: { required: true, retainedRoots: 0 },
    defaults: { maxActivePerConversation: 4, maxConcurrent: 8 }, caps: { maxActivePerConversation: 8, maxConcurrent: 32 },
    // Saved is not loaded: this process still runs without background work.
    loaded: { state: "off", enabled: false, maxActivePerConversation: 4, maxConcurrent: 8, unprotectedState: false },
  });
  expect(JSON.stringify(helpers)).not.toContain(f.cwd);
  const unknown = await fixture();
  expect(parseSettingsV2Snapshot(await unknown.service.v2.read("helpers", { helpers: true })).background).toMatchObject({ saved: { enabled: false }, loaded: { state: "unknown" } });
});

it("hides profile semantics from callers that did not negotiate Helpers and keeps unrelated edits", async () => {
  const f = await fixture({ subagents: objectForm });
  const old = parseSettingsV2Snapshot(await f.service.v2.read("delegation"));
  for (const id of ["subagents.definitions", "subagents.models"] as const) {
    expect(old.fields.find((field) => field.id === id)).toEqual({ id, saved: { state: "invalid" }, unavailable: { code: "opaque-value" } });
  }
  const capable = parseSettingsV2Snapshot(await f.service.v2.read("delegation", { helpers: true }));
  expect(capable.fields.find((field) => field.id === "subagents.definitions")?.saved).toMatchObject({ state: "value", value: [{ cells: { name: "reviewer" } }] });
  expect(await f.edit([{ kind: "rows", field: "subagents.definitions", rows: [] }], ["delegation"])).toMatchObject({ kind: "blocked", issues: [{ code: "invalid-value", field: "subagents.definitions" }] });
  expect(await f.edit([{ kind: "set", field: "subagents.maxTurns", value: 50 }], ["delegation"])).toMatchObject({ kind: "ready" });
  await expect(f.edit([{ kind: "set", field: "processJobs.enabled", value: true }], ["delegation"])).rejects.toMatchObject({ code: "agent_settings_unsupported" });
});

it("refuses activation by an earlier caller when the file uses Helpers semantics, but not by a capable one", async () => {
  const disabled = { ...objectForm, enabled: false };
  for (const subagents of [disabled, { enabled: false, models: [{ name: "fable", model }], definitions: [profile("reviewer", { model: "fable" })] }]) {
    const f = await fixture({ subagents });
    expect(await f.review({ kind: "subagents-enable" }, ["delegation", "tools"])).toMatchObject({ kind: "blocked", issues: [{ code: "inapplicable", field: "subagents.enabled" }] });
    expect(await f.review({ kind: "subagents-enable" }, HELPERS)).toMatchObject({ kind: "ready", effects: expect.arrayContaining([{ code: "delegation-expanded" }]) });
  }
  const plain = await fixture({ subagents: { enabled: false, definitions: [profile("reviewer")] } });
  expect(await plain.review({ kind: "subagents-enable" }, ["delegation", "tools"])).toMatchObject({ kind: "ready" });
});

it("opts into shared defaults explicitly, keeps rows and unknown keys, and returns to the array", async () => {
  const f = await fixture({ subagents: { enabled: true, definitions: [profile("reviewer", { maxTurns: 30 })] } });
  expect(await f.edit([{ kind: "set", field: "subagents.maxTurns", value: 50 }])).toMatchObject({ kind: "ready" });
  const widen = await f.edit([{ kind: "set", field: "subagents.definitions.defaults.allowedTools", value: ["Read", "Bash"] }]);
  expect(widen).toMatchObject({ kind: "ready", effects: expect.arrayContaining([{ code: "delegation-expanded" }]),
    changes: [{ field: "subagents.definitions.defaults.allowedTools", before: { state: "unset" }, after: { state: "value", value: ["Read", "Bash"] } }] });
  await f.save(widen);
  expect((await f.file()).subagents.definitions).toEqual({ defaults: { allowedTools: ["Read", "Bash"] }, profiles: [profile("reviewer", { maxTurns: 30 })] });
  // Logical rows edit `profiles` and keep the object form.
  const rows = parseSettingsV2Snapshot(await f.service.v2.read("delegation", { helpers: true })).fields.find((field) => field.id === "subagents.definitions")!.saved;
  const handle = rows.state === "value" && Array.isArray(rows.value) ? (rows.value[0] as { handle: string }).handle : "";
  await f.save(await f.edit([{ kind: "rows", field: "subagents.definitions", rows: [{ handle, cells: { description: "Reviews a diff." } }, { cells: profile("researcher") }] }]));
  expect((await f.file()).subagents.definitions).toEqual({ defaults: { allowedTools: ["Read", "Bash"] },
    profiles: [profile("reviewer", { maxTurns: 30, description: "Reviews a diff." }), profile("researcher")] });
  await f.save(await f.edit([{ kind: "unset", field: "subagents.definitions.defaults.allowedTools" }]));
  expect((await f.file()).subagents.definitions).toEqual([profile("reviewer", { maxTurns: 30, description: "Reviews a diff." }), profile("researcher")]);
});

it("checks a changed shared model against the loaded catalog", async () => {
  const f = await fixture({ subagents: { enabled: true, definitions: [profile("reviewer")] } });
  expect(await f.edit([{ kind: "set", field: "subagents.definitions.defaults.model", value: "anthropic:claude-unlisted-9" }]))
    .toMatchObject({ kind: "blocked", issues: [{ code: "model-unavailable", field: "subagents.definitions.defaults.model" }] });
  expect(await f.edit([{ kind: "set", field: "subagents.definitions.defaults.model", value: model }])).toMatchObject({ kind: "ready", effects: expect.arrayContaining([{ code: "delegation-model-changed" }]) });
});

it("refuses widening shared grants at the field", async () => {
  const f = await fixture({ subagents: { enabled: true, definitions: [profile("reviewer")] } });
  for (const tool of ["*", "Agent", "AgentManage"]) {
    expect(await f.edit([{ kind: "set", field: "subagents.definitions.defaults.allowedTools", value: ["Read", tool] }]))
      .toMatchObject({ kind: "blocked", issues: [{ code: "invalid-value", field: "subagents.definitions.defaults.allowedTools" }] });
  }
});

it("types only the shared ProcessJobs keys, discloses shared effects and bounds the caps", async () => {
  const f = await fixture({ subagents: { enabled: true } });
  const enable = await f.edit([{ kind: "set", field: "processJobs.enabled", value: true }, { kind: "set", field: "processJobs.maxActivePerConversation", value: 8 }]);
  expect(enable).toMatchObject({ kind: "ready" });
  expect(enable.effects).toEqual(expect.arrayContaining([{ code: "background-enabled", channel: "helpers" }, { code: "background-protection-required", channel: "helpers" }]));
  await f.save(enable);
  expect((await f.file()).processJobs).toEqual({ enabled: true, maxActivePerConversation: 8 });
  expect(await f.edit([{ kind: "set", field: "processJobs.maxConcurrent", value: 12 }])).toMatchObject({ kind: "ready", effects: expect.arrayContaining([{ code: "background-capacity-expanded", channel: "helpers" }]) });
  for (const [field, value] of [["processJobs.maxActivePerConversation", 9], ["processJobs.maxConcurrent", 33]] as const) {
    expect(await f.edit([{ kind: "set", field, value }])).toMatchObject({ kind: "blocked", issues: [{ code: "invalid-value", field }] });
  }
  // Undo needs Helpers in scope; with it, the inverse is fully disclosed.
  expect(await f.review({ kind: "undo" }, ["delegation"])).toMatchObject({ kind: "blocked", issues: [{ code: "undo-unavailable" }] });
  expect(await f.review({ kind: "undo" }, HELPERS)).toMatchObject({ kind: "ready", effects: expect.arrayContaining([{ code: "background-disabled", channel: "helpers" }]) });
  const disable = await f.edit([{ kind: "unset", field: "processJobs.enabled" }, { kind: "unset", field: "processJobs.maxActivePerConversation" }]);
  await f.save(disable);
  expect((await f.file())).not.toHaveProperty("processJobs");
});

it("never lets a console inverse change the trusted-host gate and gates hidden ProcessJobs or profile semantics", () => {
  const plain = { subagents: { enabled: true, definitions: [profile("a")] } };
  expect(helpersInverseRefused({ processJobs: { enabled: true } }, { processJobs: { enabled: true, unsafeAllowUnprotectedState: true } }, true)).toBe(true);
  expect(helpersInverseRefused({ processJobs: { enabled: true, unsafeAllowUnprotectedState: true } }, { processJobs: { enabled: true } }, true)).toBe(true);
  expect(helpersInverseRefused({ processJobs: { enabled: true } }, {}, false)).toBe(true);
  expect(helpersInverseRefused({ processJobs: { enabled: true } }, {}, true)).toBe(false);
  expect(helpersInverseRefused({ subagents: objectForm }, { subagents: { ...objectForm, enabled: false } }, false)).toBe(true);
  expect(helpersInverseRefused({ subagents: objectForm, runtime: { maxTurns: 2 } }, { subagents: objectForm }, false)).toBe(false);
  expect(helpersInverseRefused(plain, { subagents: { ...plain.subagents, enabled: false } }, false)).toBe(false);
  // The file-only Antigravity CLI command and folders never change through a console restore, negotiated or not.
  const agy = (command: string) => ({ subagents: { ...plain.subagents, antigravity: { command, roots: ["/fictional/work"] } } });
  expect(helpersInverseRefused(agy("/fictional/a/agy"), agy("/fictional/b/agy"), true, true)).toBe(true);
  expect(helpersInverseRefused(agy("/fictional/a/agy"), plain, true, true)).toBe(true);
  // Antigravity CLI profiles change only for a console with their cells.
  const routed = { subagents: { ...plain.subagents, definitions: [{ name: "builder", description: "Fictional.", prompt: "Build.", model: "@antigravity-cli" }] } };
  expect(usesAntigravitySemantics(routed as never)).toBe(true);
  expect(helpersInverseRefused(plain, routed, true, false)).toBe(true);
  expect(helpersInverseRefused(plain, routed, true, true)).toBe(false);
  expect(usesHelperSemantics(plain)).toBe(false);
  expect(usesHelperSemantics({ subagents: { definitions: [profile("a", { model: "fable" })] } })).toBe(true);
  expect(usesHelperSemantics({ subagents: { definitions: [profile("a", { model: { model: "fable" } })] } })).toBe(false);
});

it("reads loaded background state from startup state only, never as off when unproven", () => {
  const settings = { enabled: true, maxActivePerConversation: 6, maxConcurrent: 8, unsafeAllowUnprotectedState: false } as never;
  const posture = { suppressSyntheticSandbox: false } as never;
  expect(loadedBackground({ preparedProcessJobs: undefined, processJobsService: undefined, processJobsDegradation: undefined })).toEqual({ state: "unknown" });
  expect(loadedBackground({ preparedProcessJobs: undefined, processJobsService: undefined, processJobsDegradation: { stateDir: "x", reason: "y" } })).toEqual({ state: "degraded" });
  const prepared = { settings, protectionPosture: posture };
  expect(loadedBackground({ preparedProcessJobs: prepared, processJobsService: undefined, processJobsDegradation: undefined })).toMatchObject({ state: "unknown", maxActivePerConversation: 6 });
  expect(loadedBackground({ preparedProcessJobs: prepared, processJobsService: { health: { state: "degraded" } } as never, processJobsDegradation: undefined })).toMatchObject({ state: "degraded" });
  expect(loadedBackground({ preparedProcessJobs: prepared, processJobsService: { health: { state: "ok" } } as never, processJobsDegradation: undefined })).toMatchObject({ state: "running", enabled: true });
  expect(loadedBackground({ preparedProcessJobs: { settings: { ...(settings as object), enabled: false } as never, protectionPosture: posture }, processJobsService: undefined, processJobsDegradation: undefined })).toMatchObject({ state: "off" });
});

it("checks the shared grant field exactly: blocking Agent or AgentManage for profiles is allowed", async () => {
  const f = await fixture({ subagents: { enabled: true, definitions: [profile("reviewer")] } });
  const deny = await f.edit([{ kind: "set", field: "subagents.definitions.defaults.disallowedTools", value: ["Agent", "AgentManage", "Bash"] }]);
  expect(deny).toMatchObject({ kind: "ready" });
  await f.save(deny);
  expect((await f.file()).subagents.definitions).toEqual({ defaults: { disallowedTools: ["Agent", "AgentManage", "Bash"] }, profiles: [profile("reviewer")] });
  expect(await f.edit([{ kind: "set", field: "subagents.definitions.defaults.allowedTools", value: ["Read", "AgentManage"] }]))
    .toMatchObject({ kind: "blocked", issues: [{ code: "invalid-value", field: "subagents.definitions.defaults.allowedTools" }] });
});

// The edits the console's background setup drafts (see the webapp's
// subagents-model): only what differs from the effective value.
const setup8x4h = [
  { kind: "set", field: "subagents.enabled", value: true },
  { kind: "set", field: "subagents.maxConcurrent", value: 8 },
  { kind: "set", field: "processJobs.enabled", value: true },
  { kind: "set", field: "processJobs.maxActivePerConversation", value: 8 },
] as const satisfies readonly SettingsV2Edit[];

it("applies the background setup to a fresh agent, discloses every shared effect and undoes the combination exactly", async () => {
  const f = await fixture();
  const plan = await f.edit(setup8x4h);
  expect(plan).toMatchObject({ kind: "ready" });
  expect(plan.effects).toEqual(expect.arrayContaining([{ code: "delegation-expanded" }, { code: "background-enabled", channel: "helpers" },
    { code: "background-protection-required", channel: "helpers" }]));
  expect(plan.effects).not.toContainEqual({ code: "background-unprotected-state", channel: "helpers" });
  await f.save(plan);
  const saved = await f.file();
  expect(saved.subagents).toEqual({ enabled: true, maxConcurrent: 8 });
  expect(saved.processJobs).toEqual({ enabled: true, maxActivePerConversation: 8 });
  expect(() => resolveJsonMonoAgentConfig({ cwd: f.cwd, json: saved })).not.toThrow();
  // Saved is not loaded: without a startup readback the running state stays unknown.
  expect(parseSettingsV2Snapshot(await f.service.v2.read("helpers", { helpers: true })).background).toMatchObject({ saved: { enabled: true, maxActivePerConversation: 8 }, protection: { required: true }, loaded: { state: "unknown" } });
  // Undo of the combined save is refused without Helpers, and restores the exact file with it.
  expect(await f.review({ kind: "undo" }, ["delegation", "tools"])).toMatchObject({ kind: "blocked", issues: [{ code: "undo-unavailable" }] });
  const undo = await f.review({ kind: "undo" }, HELPERS);
  expect(undo).toMatchObject({ kind: "ready" });
  expect(undo.effects).toEqual(expect.arrayContaining([{ code: "background-disabled", channel: "helpers" }]));
  await f.save(undo);
  expect(await f.text()).toBe(f.original);
});

it("applies the background setup to a restrictive agent by appending the delegation tools, never removing a deny", async () => {
  const f = await fixture({ subagents: { enabled: false, maxPerTurn: 2 } }, undefined, inspectEffectiveSandboxBoundary,
    { tools: { allowedTools: ["Read", "Grep"], disallowedTools: ["Bash"] }, sandbox: { mode: "native", network: { mode: "none" } } });
  const plan = await f.edit([...setup8x4h, { kind: "set", field: "tools.allowedTools", value: ["Read", "Grep", "Agent", "AgentManage"] }]);
  expect(plan).toMatchObject({ kind: "ready" });
  expect(plan.effects).toEqual(expect.arrayContaining([{ code: "tools-expanded" }, { code: "background-enabled", channel: "helpers" }]));
  // Configured native protection now also guards the job storage: disclosed, not assumed.
  expect(plan.effects).toContainEqual({ code: "background-protection-required", channel: "helpers" });
  await f.save(plan);
  const saved = await f.file();
  expect(saved.tools).toEqual({ allowedTools: ["Read", "Grep", "Agent", "AgentManage"], disallowedTools: ["Bash"] });
  // The low start budget is the user's own setting: setup never changes it.
  expect(saved.subagents).toEqual({ enabled: true, maxPerTurn: 2, maxConcurrent: 8 });
  const resolved = resolveJsonMonoAgentConfig({ cwd: f.cwd, json: saved });
  expect(resolved.subagents?.maxPerTurn).toBe(2);
});

const boundary = (patch: Partial<Awaited<ReturnType<Inspect>>>): Inspect => async (config, input) => ({ ...await inspectEffectiveSandboxBoundary(config, input), ...patch });

it("reports a failed root registry as blocked protection, never as removed", async () => {
  const f = await fixture({ subagents: { enabled: true } }, { state: "degraded" }, boundary({ blocked: true, processJobsRequired: true, retainedRootCount: 0 }));
  expect(parseSettingsV2Snapshot(await f.service.v2.read("helpers", { helpers: true })).background)
    .toMatchObject({ support: "supported", protection: { required: true, retainedRoots: 0, blocked: true }, loaded: { state: "degraded" } });
  const plan = await f.edit([{ kind: "set", field: "processJobs.enabled", value: true }]);
  expect(plan.effects).toContainEqual({ code: "background-enabled", channel: "helpers" });
  expect(plan.effects).not.toContainEqual({ code: "background-protection-removed", channel: "helpers" });
});

it("never claims a working sandbox engine: protection is required but unprobed, with a missing engine or not", async () => {
  // Nothing in inspection or Review starts the engine; afterEach asserts no child process ran.
  const f = await fixture({ subagents: { enabled: true }, processJobs: { enabled: true } }, { state: "running", enabled: true, maxActivePerConversation: 4, maxConcurrent: 8, unprotectedState: false });
  const read = parseSettingsV2Snapshot(await f.service.v2.read("helpers", { helpers: true }));
  expect(read.background?.protection).toEqual({ required: true, retainedRoots: 0 });
  expect(Object.keys(read.background ?? {}).sort()).toEqual(["caps", "defaults", "loaded", "protection", "saved", "support"]);
  const off = await fixture({ subagents: { enabled: true } });
  const plan = await off.edit([{ kind: "set", field: "processJobs.enabled", value: true }]);
  expect(plan.effects).toContainEqual({ code: "background-protection-required", channel: "helpers" });
});

it("keeps the trusted-host posture JSON-only: disabling before first start is refused, retained roots keep it disclosed", async () => {
  const unsafe = { sandbox: { mode: "off" }, processJobs: { enabled: true, unsafeAllowUnprotectedState: true } };
  const fresh = await fixture({ subagents: { enabled: true }, ...unsafe });
  expect(parseSettingsV2Snapshot(await fresh.service.v2.read("helpers", { helpers: true })).background)
    .toMatchObject({ saved: { enabled: true, unprotectedState: true }, protection: { required: false, retainedRoots: 0 } });
  // No roots were ever retained: the gate alone, with jobs off, is an invalid file, and Review says so.
  expect(await fresh.edit([{ kind: "set", field: "processJobs.enabled", value: false }])).toMatchObject({ kind: "blocked" });
  expect(await fresh.edit([{ kind: "set", field: "processJobs.enabled", value: false }])).toMatchObject({ issues: [{ code: "candidate-invalid" }] });
  // Roots retained from earlier runs stay unprotected under the gate; the read discloses both facts.
  const retained = await fixture({ subagents: { enabled: true }, ...unsafe }, undefined, boundary({ retainedRootCount: 2 }));
  expect(parseSettingsV2Snapshot(await retained.service.v2.read("helpers", { helpers: true })).background)
    .toMatchObject({ saved: { unprotectedState: true }, protection: { required: false, retainedRoots: 2 } });
  // The gate has no field: a crafted edit naming it fails before Review.
  await expect(retained.edit([{ kind: "set", field: "processJobs.unsafeAllowUnprotectedState" as never, value: false }])).rejects.toBeDefined();
});

it("separates a save from what the running agent loaded", async () => {
  const f = await fixture({ subagents: { enabled: true } }, { state: "off", enabled: false, maxActivePerConversation: 4, maxConcurrent: 8, unprotectedState: false });
  await f.save(await f.edit([{ kind: "set", field: "processJobs.enabled", value: true }, { kind: "set", field: "processJobs.maxConcurrent", value: 12 }]));
  expect(parseSettingsV2Snapshot(await f.service.v2.read("helpers", { helpers: true })).background).toMatchObject({
    saved: { enabled: true, maxConcurrent: 12 }, loaded: { state: "off", enabled: false, maxConcurrent: 8 } });
});

it("keeps the running sandbox read on what this process loaded after a Save-only background change", async () => {
  // The running process started with jobs off, native protection and host fallback, and no engine.
  const sandbox = { mode: "native", fallback: "unsafe-host-process", unsafeAllowHostProcess: true, network: { mode: "none" } };
  const startup = await loadProcessJobsSettings({ cwd: process.cwd(), configPath: join(process.cwd(), "absent.config.json") });
  const f = await fixture({ subagents: { enabled: true }, sandbox }, undefined, inspectEffectiveSandboxBoundary, { tools: { allowedTools: ["*"] } },
    { loadedSandbox: () => ({ engineAvailable: false }), loadedProcessJobs: () => startup });
  const before = parseSettingsV2Snapshot(await f.service.v2.read("sandbox")).sandbox;
  expect(before).toMatchObject({ effective: "unsafe-host-process" });
  await f.save(await f.edit([{ kind: "set", field: "processJobs.enabled", value: true }]));
  // Saved, not loaded: the running fallback is still the host, not a fail-closed job sandbox.
  expect(parseSettingsV2Snapshot(await f.service.v2.read("sandbox")).sandbox).toMatchObject({ effective: "unsafe-host-process" });
  // The saved facts still show the new requirement.
  expect(parseSettingsV2Snapshot(await f.service.v2.read("helpers", { helpers: true })).background).toMatchObject({ saved: { enabled: true }, protection: { required: true } });
});

it("refuses an earlier console that would introduce a model choice name, enabled or not", async () => {
  for (const enabled of [true, false]) {
    const f = await fixture({ subagents: { enabled, models: [{ name: "fable", model }], definitions: [profile("reviewer", { model })] } });
    const rows = parseSettingsV2Snapshot(await f.service.v2.read("delegation")).fields.find((field) => field.id === "subagents.definitions")!.saved;
    const handle = rows.state === "value" && Array.isArray(rows.value) ? (rows.value[0] as { handle: string }).handle : "";
    expect(await f.edit([{ kind: "rows", field: "subagents.definitions", rows: [{ handle, cells: { model: "fable" } }] }], ["delegation", "tools"]))
      .toMatchObject({ kind: "blocked", issues: [{ code: "invalid-value", field: "subagents.definitions" }] });
    // A console with Helpers may write it.
    expect(await f.edit([{ kind: "rows", field: "subagents.definitions", rows: [{ handle, cells: { model: "fable" } }] }])).toMatchObject({ kind: "ready" });
  }
});

it("discloses restored skill access when a shared ReadSkill block is removed, forward and as Undo", async () => {
  const f = await fixture({ context: { identityPath: "IDENTITY.md", skillsRoot: "skills", skillDisclosure: "index" }, subagents: { enabled: true, definitions: [profile("reviewer")] } });
  const block = await f.edit([{ kind: "set", field: "subagents.definitions.defaults.disallowedTools", value: ["ReadSkill"] }]);
  expect(block.effects ?? []).not.toContainEqual({ code: "delegation-expanded" });
  await f.save(block);
  const undo = await f.review({ kind: "undo" }, HELPERS);
  expect(undo).toMatchObject({ kind: "ready", effects: expect.arrayContaining([{ code: "delegation-expanded" }]) });
  expect(await f.edit([{ kind: "unset", field: "subagents.definitions.defaults.disallowedTools" }])).toMatchObject({ kind: "ready", effects: expect.arrayContaining([{ code: "delegation-expanded" }]) });
  // The legacy spelling counts the same.
  await f.save(undo);
  const legacy = await f.edit([{ kind: "set", field: "subagents.definitions.defaults.disallowedTools", value: ["read_skill"] }]);
  await f.save(legacy);
  expect(await f.edit([{ kind: "unset", field: "subagents.definitions.defaults.disallowedTools" }])).toMatchObject({ effects: expect.arrayContaining([{ code: "delegation-expanded" }]) });
});

it("saves shared Antigravity CLI model choices once, discloses skipped permissions as high risk, and refuses removing a choice in use", async () => {
  const f = await fixture({ subagents: { enabled: true, definitions: [profile("reviewer")] } });
  const read = async () => {
    const snapshot = parseSettingsV2Snapshot(await f.service.v2.read("delegation", { helpers: true, antigravity: true }));
    const value = (id: string) => { const saved = snapshot.fields.find((field) => field.id === id)!.saved; return saved.state === "value" ? saved.value as { handle: string; cells: Record<string, unknown> }[] : []; };
    return { profiles: value("subagents.definitions"), models: value("subagents.models") };
  };
  const choice = (effort: string, extra: Record<string, unknown> = {}) => ({ name: `hydrogen-${effort}`, model: "@antigravity-cli", antigravityModel: `gemini-4-hydrogen-${effort}`, ...extra });
  const before = await read();
  const edits = (builder: Record<string, unknown>, extra: Record<string, unknown> = {}) => [
    { kind: "rows", field: "subagents.models", rows: [{ cells: choice("low", { label: "Gemini 4 Hydrogen (low)", ...extra }) }, { cells: choice("medium") }] },
    { kind: "rows", field: "subagents.definitions", rows: [{ handle: before.profiles[0]!.handle, cells: {} },
      { cells: { name: "builder", description: "Builds a fictional change.", prompt: "Build.", model: "@antigravity-cli", ...builder } },
      { cells: { name: "fast", description: "Fictional quick helper.", prompt: "Be quick.", model: "@antigravity-cli", antigravityChoices: ["hydrogen-medium"], antigravityMode: "skip-permissions" } }] },
  ] as const satisfies readonly SettingsV2Edit[];
  // A profile that can use both models must pick its default; none is taken from the list order, and a shared mark is refused.
  expect(await f.edit(edits({}))).toMatchObject({ kind: "blocked" });
  await expect(f.edit(edits({ antigravityDefault: "hydrogen-low" }, { default: true }))).rejects.toThrow(/Invalid agent settings request/u);
  const plan = await f.edit([
    { kind: "rows", field: "subagents.models", rows: [{ cells: choice("low", { label: "Gemini 4 Hydrogen (low)" }) }, { cells: choice("medium") }] },
    { kind: "rows", field: "subagents.definitions", rows: [{ handle: before.profiles[0]!.handle, cells: {} },
      { cells: { name: "builder", description: "Builds a fictional change.", prompt: "Build.", model: "@antigravity-cli", antigravityDefault: "hydrogen-low" } },
      { cells: { name: "fast", description: "Fictional quick helper.", prompt: "Be quick.", model: "@antigravity-cli", antigravityChoices: ["hydrogen-medium"], antigravityMode: "skip-permissions" } }] },
  ]);
  expect(plan).toMatchObject({ kind: "ready", effects: expect.arrayContaining([{ code: "antigravity-cli" }, { code: "antigravity-skip-permissions" }]) });
  await f.save(plan);
  expect((await f.file()).subagents.models).toEqual([choice("low", { label: "Gemini 4 Hydrogen (low)" }), choice("medium")]);
  const saved = await read();
  expect(saved.models.map((row) => row.cells.antigravityModel)).toEqual(["gemini-4-hydrogen-low", "gemini-4-hydrogen-medium"]);
  // Removing a choice a profile names is refused before anything is written.
  const text = await f.text();
  expect(await f.edit([{ kind: "rows", field: "subagents.models", rows: [{ handle: saved.models[0]!.handle, cells: {} }] }])).toMatchObject({ kind: "blocked" });
  expect(await f.text()).toBe(text);
  // A model listed at several efforts round-trips its exact IDs as `effort=id` cells; a malformed cell is refused.
  const family = { name: "hydrogen", model: "@antigravity-cli", antigravityModel: "gemini-4-hydrogen", antigravityEfforts: ["high=gemini-4-hydrogen-high", "xhigh=gemini-4-hydrogen-xhigh"] };
  const keep = saved.models.map((row) => ({ handle: row.handle, cells: {} }));
  // Malformed, unknown, repeated or empty efforts and repeated IDs are refused before any conversion, never kept last-wins.
  for (const bad of [["low"], [], ["ultra=gemini-4-hydrogen-high"], ["high=gemini-4-hydrogen-high", "high=gemini-4-hydrogen-xhigh"],
    ["high=gemini-4-hydrogen-high", "xhigh=gemini-4-hydrogen-high"], ["high=gemini-4-hydrogen-high=x"]]) {
    await expect(f.edit([{ kind: "rows", field: "subagents.models", rows: [...keep, { cells: { ...family, antigravityEfforts: bad } }] }])).rejects.toThrow(/Invalid agent settings request/u);
  }
  await f.save(await f.edit([{ kind: "rows", field: "subagents.models", rows: [...keep, { cells: family }] }]));
  expect((await f.file()).subagents.models[2]).toEqual({ ...family, antigravityEfforts: { high: "gemini-4-hydrogen-high", xhigh: "gemini-4-hydrogen-xhigh" } });
  expect((await read()).models[2]!.cells.antigravityEfforts).toEqual(["high=gemini-4-hydrogen-high", "xhigh=gemini-4-hydrogen-xhigh"]);
  const afterFamily = await f.text();
  // Discovery is an explicit action bound to this process; with no agy here it says so and changes nothing.
  const { process: identity } = await f.service.v2.read("delegation");
  // Without the running agent's sandbox boundary, discovery runs nothing.
  expect(await f.service.v2.antigravityModels!({ version: 2, process: identity })).toMatchObject({ version: 2, status: "unavailable", reason: "sandbox", models: [] });
  await expect(f.service.v2.antigravityModels!({ version: 2, process: { ...identity, pid: identity.pid + 1 } })).rejects.toThrow();
  expect(await f.text()).toBe(afterFamily);
  // An earlier console sees the shared choices as opaque too.
  expect(parseSettingsV2Snapshot(await f.service.v2.read("delegation", { helpers: true })).fields.find((field) => field.id === "subagents.models"))
    .toMatchObject({ unavailable: { code: "opaque-value" } });
});

it("routes a profile through Antigravity CLI only with Helpers, Review discloses it, and earlier consoles see it as opaque", async () => {
  const f = await fixture({ subagents: { enabled: true, definitions: [profile("reviewer")] } });
  const cli = { name: "builder", description: "Builds a fictional change.", prompt: "Build.", model: "@antigravity-cli", antigravityModel: "example-model-1", antigravityMode: "read-only" };
  const snapshot = parseSettingsV2Snapshot(await f.service.v2.read("delegation", { helpers: true, antigravity: true }));
  expect(snapshot.antigravity).toBe(true);
  const rows = snapshot.fields.find((field) => field.id === "subagents.definitions")!.saved;
  const handle = rows.state === "value" && Array.isArray(rows.value) ? (rows.value[0] as { handle: string }).handle : "";
  // Without the Antigravity capability a console can't introduce the route.
  expect(await f.edit([{ kind: "rows", field: "subagents.definitions", rows: [{ handle, cells: {} }, { cells: cli }] }], HELPERS, false))
    .toMatchObject({ kind: "blocked", issues: [{ code: "invalid-value", field: "subagents.definitions" }] });
  const plan = await f.edit([{ kind: "rows", field: "subagents.definitions", rows: [{ handle, cells: {} }, { cells: cli }] }]);
  expect(plan).toMatchObject({ kind: "ready", effects: expect.arrayContaining([{ code: "antigravity-cli" }]) });
  await f.save(plan);
  expect((await f.file()).subagents.definitions).toEqual([profile("reviewer"), cli]);
  // Widening the mode is reviewed again; a narrower one is not.
  const saved = parseSettingsV2Snapshot(await f.service.v2.read("delegation", { helpers: true, antigravity: true })).fields.find((field) => field.id === "subagents.definitions")!.saved;
  const handles = saved.state === "value" && Array.isArray(saved.value) ? (saved.value as { handle: string; cells: Record<string, unknown> }[]) : [];
  expect(handles[1]!.cells).toMatchObject({ model: "@antigravity-cli", antigravityModel: "example-model-1", antigravityMode: "read-only" });
  const widen = await f.edit([{ kind: "rows", field: "subagents.definitions", rows: [{ handle: handles[0]!.handle, cells: {} }, { handle: handles[1]!.handle, cells: { antigravityMode: "accept-edits" } }] }]);
  expect(widen).toMatchObject({ kind: "ready", effects: expect.arrayContaining([{ code: "antigravity-cli" }]) });
  // An earlier console cannot read or edit profiles it would show as built-in.
  expect(usesHelperSemantics(await f.file() as never)).toBe(true);
  const earlier = parseSettingsV2Snapshot(await f.service.v2.read("delegation")).fields.find((field) => field.id === "subagents.definitions");
  expect(earlier).toMatchObject({ saved: { state: "invalid" }, unavailable: { code: "opaque-value" } });
  // A Helpers console from before Antigravity CLI gets the same opaque field and no marker, so its parser accepts the snapshot.
  const helpersV1 = parseSettingsV2Snapshot(await f.service.v2.read("delegation", { helpers: true }));
  expect(helpersV1.antigravity).toBeUndefined();
  expect(helpersV1.fields.find((field) => field.id === "subagents.definitions")).toMatchObject({ saved: { state: "invalid" }, unavailable: { code: "opaque-value" } });
  expect(JSON.stringify(helpersV1)).not.toContain("antigravity");
  expect(await f.edit([{ kind: "set", field: "subagents.enabled", value: false }], HELPERS, false)).toMatchObject({ kind: "ready" });
  // Nor may it change or Undo those profiles.
  expect(await f.edit([{ kind: "rows", field: "subagents.definitions", rows: [{ handle: handles[0]!.handle, cells: {} }] }], HELPERS, false)).toMatchObject({ kind: "blocked" });
  // Refused settings never reach the file.
  expect(await f.edit([{ kind: "rows", field: "subagents.definitions", rows: [{ handle: handles[0]!.handle, cells: {} }, { handle: handles[1]!.handle, cells: { allowedTools: ["Read"] } }] }]))
    .toMatchObject({ kind: "blocked" });
});

it("Antigravity model discovery runs one listing per agent at a time, inside the running boundary, and always clears it", async () => {
  const cwd = trustedTestScratch(".helpers-discovery-"); roots.push(cwd);
  const configPath = join(cwd, "mono-agent.config.json");
  const config = { runtime: { model }, context: { identityPath: "IDENTITY.md" }, tools: { allowedTools: ["*"] } };
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await writeFile(join(cwd, "IDENTITY.md"), "# Atlas\n", { mode: 0o600 });
  const resolved = resolveJsonMonoAgentConfig({ cwd, json: config });
  const catalog = buildProviderModelCatalog({ configuredRoutes: configuredRuntimeModels(resolved.runtime), providers: resolveConfiguredProviders(resolved).entries });
  let release!: () => void;
  const discover = vi.fn(async (_config: unknown, sandbox: unknown) => {
    if (sandbox === undefined || (sandbox as { blocked: boolean }).blocked) return { status: "unavailable" as const, reason: "sandbox" as const, models: [] as [], checkedAt: "2026-01-01T00:00:00.000Z" };
    await new Promise<void>((resolve) => { release = resolve; });
    return { status: "ok" as const, models: [{ id: "example-model-1" }], checkedAt: "2026-01-01T00:00:00.000Z" };
  });
  const boundary = { blocked: false, policy: { mode: "native" } };
  const service = (sandbox: () => unknown) => createAgentSettingsService({ cwd, configPath, env: { HOME: cwd, PATH: cwd }, loaded: resolved, catalog, provenance: async () => "Fixture", routeInputsKnown: true,
    log: vi.fn(), policy: { desktopHome: cwd, desktopSupported: false, getuid: () => process.getuid!(), sandboxBoundary: inspectEffectiveSandboxBoundary },
    antigravityDiscoverySandbox: sandbox as never, discoverAntigravityModels: discover as never });
  // Two consoles of the same agent (for example across a channel restart) share one listing.
  const [first, second] = [service(() => boundary), service(() => boundary)];
  const ask = async (owner: ReturnType<typeof service>) => owner.v2.antigravityModels!({ version: 2, process: (await owner.v2.read("delegation")).process });
  const pending = [ask(first), ask(second), ask(first)];
  await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(1));
  expect(discover.mock.calls[0]![1]).toBe(boundary);
  release();
  for (const result of await Promise.all(pending)) expect(result).toMatchObject({ status: "ok", models: [{ id: "example-model-1" }] });
  // Settled listings are cleared: a later request runs again, and a failure clears too.
  const again = ask(first); await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(2)); release(); await again;
  discover.mockImplementationOnce(async () => { throw new Error("fictional failure"); });
  expect(await ask(first)).toMatchObject({ status: "unavailable", reason: "failed", models: [] });
  // A boundary that can't be determined or is unavailable runs nothing.
  expect(await ask(service(() => { throw new Error("no boundary"); }))).toMatchObject({ status: "unavailable", reason: "sandbox" });
  expect(await ask(service(() => ({ blocked: true })))).toMatchObject({ status: "unavailable", reason: "sandbox" });
  expect(discover.mock.calls.at(-1)![1]).toEqual({ blocked: true });
});

it("retains opaque instructions and defaults across mixed role review, save, grant changes and inverse", async () => {
  const f = await fixture({ subagents: objectForm });
  const rows = async (id: string) => {
    const view = await f.service.v2.read("delegation", { helpers: true, antigravity: true });
    const value = parseSettingsV2Snapshot(view).fields.find((field) => field.id === id)!.saved;
    if (value.state !== "value") throw new Error(value.state);
    return value.value as { handle: string; cells: Record<string, unknown> }[];
  };
  const existing = (await rows("subagents.definitions"))[0]!.handle;
  const native = (await rows("subagents.models"))[0]!.handle;
  const external = { name: "external", model: "@antigravity-cli", antigravityModel: "fictional-id" };
  const models = { kind: "rows", field: "subagents.models", rows: [{ handle: native, cells: {} }, { cells: external }] } as const;
  const cells = { model: "@choices", modelChoices: ["external", "fable"], defaultModel: "fable", shareWithAntigravity: true, antigravityMode: "skip-permissions", effort: "high" };
  const edits = [models, { kind: "rows", field: "subagents.definitions", rows: [{ handle: existing, cells }] }] as const;
  expect(await f.edit(edits, HELPERS, false)).toMatchObject({ kind: "blocked" });
  const preview = await f.edit(edits);
  expect(preview).toMatchObject({ kind: "ready", effects: expect.arrayContaining([{ code: "antigravity-cli" }, { code: "antigravity-skip-permissions" }, { code: "delegation-model-changed" }]) });
  expect(JSON.stringify(preview)).not.toContain("Work carefully.");
  await f.save(preview);
  const saved = await f.file();
  expect(saved.subagents.definitions).toEqual({ defaults: objectForm.definitions.defaults, profiles: [{ ...objectForm.definitions.profiles[0], ...cells }] });
  expect((await rows("subagents.definitions"))[0]!.cells).toMatchObject({ ...cells, prompt: { bytes: 15 } });
  const legacy = parseSettingsV2Snapshot(await f.service.v2.read("delegation", { helpers: true }));
  for (const id of ["subagents.models", "subagents.definitions"]) expect(legacy.fields.find((p) => p.id === id)).toMatchObject({ saved: { state: "invalid" }, unavailable: { code: "opaque-value" } });
  const named = await rows("subagents.models");
  const patch = (change: Record<string, string>) => f.edit([{ kind: "rows", field: "subagents.models", rows: [{ handle: named[0]!.handle, cells: {} }, { handle: named[1]!.handle, cells: change }] }]);
  expect(await patch({ antigravityModel: "new-id" })).toMatchObject({ kind: "ready", effects: expect.arrayContaining([{ code: "antigravity-cli" }, { code: "delegation-model-changed" }]) });
  expect(await f.edit([{ kind: "rows", field: "subagents.models", rows: [{ handle: named[0]!.handle, cells: {} }] }])).toMatchObject({ kind: "blocked" });
  expect(helpersInverseRefused(saved as never, JSON.parse(f.original), true, false)).toBe(true);
  const inverse = await f.review({ kind: "undo" }, HELPERS);
  expect(inverse).toMatchObject({ kind: "ready", effects: expect.arrayContaining([{ code: "delegation-model-changed" }]) });
  await f.save(inverse);
  expect((await f.file()).subagents).toEqual(objectForm);
});

it("reviews the first external approval for all-model roles through an inventory-only edit", async () => {
  const { prompt: _prompt, ...fixed } = profile("reviewer", { model: "@choices", modelChoices: ["local"], defaultModel: "local", effort: "low", promptPath: "instructions.md" });
  const f = await fixture({ subagents: { enabled: false, models: [{ name: "local", model }], definitions: [fixed] } });
  const instructions = join(f.cwd, "instructions.md");
  await writeFile(instructions, "Check the fictional example.", { mode: 0o600 });
  const read = async (enable: boolean, helpers = true, antigravity = true) => parseSettingsV2Snapshot(await f.service.v2.read("delegation", { helpers, antigravity, subagentAllModels: enable }));
  const rows = async (field: "subagents.definitions" | "subagents.models") => {
    const value = (await read(true)).fields.find(({ id }) => id === field)!.saved;
    if (value.state !== "value") throw new Error(value.state);
    return value.value as readonly { handle: string }[];
  };
  const change = async (cells: Record<string, "@all" | string | null | true>, offered = true, groups = HELPERS) => f.review({ kind: "edit", basic: [],
    edits: [{ kind: "rows", field: "subagents.definitions", rows: [{ handle: (await rows("subagents.definitions"))[0]!.handle, cells }] }] }, groups, true, offered);
  await expect(change({ modelChoices: "@all" }, false)).rejects.toMatchObject({ code: "agent_settings_invalid" });
  expect(await change({ modelChoices: "@all" }, true, ["delegation"])).toMatchObject({ kind: "blocked" });
  const dynamic = await change({ modelChoices: "@all" });
  expect(dynamic).toMatchObject({ kind: "ready", effects: expect.arrayContaining([{ code: "subagent-all-models" }]) });
  expect(dynamic.effects).not.toContainEqual({ code: "antigravity-cli" });
  await f.save(dynamic);
  expect((await f.file()).subagents.definitions).toEqual([{ ...fixed, modelChoices: "@all" }]);
  for (const snapshot of [await read(false), await read(true, false), await read(true, true, false)]) {
    expect(snapshot).not.toHaveProperty("subagentAllModels");
    expect(snapshot.fields.filter(({ id }) => id === "subagents.definitions" || id === "subagents.models").map(({ saved }) => saved.state)).toEqual(["invalid", "invalid"]);
  }
  expect(await read(true)).toMatchObject({ subagentAllModels: true });
  expect(await f.review({ kind: "undo" }, HELPERS)).toMatchObject({ kind: "blocked", issues: [{ code: "undo-unavailable" }] });
  expect(await f.review({ kind: "subagents-enable" }, HELPERS)).toMatchObject({ kind: "blocked" });
  expect(await f.review({ kind: "subagents-enable" }, HELPERS, true, true)).toMatchObject({ kind: "ready", effects: expect.arrayContaining([{ code: "subagent-all-models" }]) });
  const saved = await f.file();
  expect(helpersInverseRefused(saved, JSON.parse(f.original), true)).toBe(true); // managed console recovery
  expect(helpersInverseRefused(saved, JSON.parse(f.original), true, true, true)).toBe(false); // negotiated agent Undo
  await f.save(await f.review({ kind: "undo" }, HELPERS, true, true));
  expect(await f.text()).toBe(f.original);
  await f.save(await change({ modelChoices: "@all" }));

  const editModels = async (add: readonly Record<string, string>[], keep = true, negotiated = true) => f.review({ kind: "edit", basic: [], edits: [{ kind: "rows", field: "subagents.models",
    rows: [...(keep ? (await rows("subagents.models")).map(({ handle }) => ({ handle, cells: {} })) : []), ...add.map((cells) => ({ cells }))] }] }, HELPERS, true, negotiated);
  const outside = { name: "outside", model: "@antigravity-cli", antigravityModel: "example-model" };
  expect(await editModels([outside], true, false)).toMatchObject({ kind: "blocked" });
  const beforeExternal = await f.text();
  await rm(instructions);
  expect(await editModels([outside])).toMatchObject({ kind: "blocked", issues: [{ code: "unsafe-path" }] });
  await writeFile(instructions, "Check the fictional example.", { mode: 0o600 });
  const firstExternal = await editModels([outside]);
  expect(firstExternal).toMatchObject({ kind: "ready", changes: [{ field: "subagents.models" }], effects: expect.arrayContaining([{ code: "subagent-all-models" }, { code: "antigravity-cli" }]) });
  expect(firstExternal.effects).not.toContainEqual({ code: "antigravity-skip-permissions" });
  await f.save(firstExternal);
  const afterExternal = await f.file();
  expect(afterExternal.subagents.definitions).toEqual([{ ...fixed, modelChoices: "@all" }]);
  expect(resolveJsonMonoAgentConfig({ cwd: f.cwd, json: afterExternal }).subagents?.definitions?.[0]?.choicePolicy).toMatchObject({
    shareWithAntigravity: true, antigravityMode: "auto", choices: [{ name: "local" }, { name: "outside" }],
  });
  expect(await f.review({ kind: "undo" }, HELPERS)).toMatchObject({ kind: "blocked", issues: [{ code: "undo-unavailable" }] });
  await f.save(await f.review({ kind: "undo" }, HELPERS, true, true));
  expect(await f.text()).toBe(beforeExternal);
  await f.save(await editModels([outside]));
  expect(await editModels([outside], false)).toMatchObject({ kind: "blocked" }); // cannot lose the default
  await f.save(await f.review({ kind: "subagents-enable" }, HELPERS, true, true));
  expect(await change({ shareWithAntigravity: true })).toMatchObject({ kind: "blocked" });
  const mode = await change({ antigravityMode: "skip-permissions" });
  expect(mode.effects).toEqual(expect.arrayContaining([{ code: "subagent-all-models" }, { code: "antigravity-cli" }, { code: "antigravity-skip-permissions" }]));
  await f.save(mode);
  const later = await editModels([{ name: "later", model: "@antigravity-cli", antigravityModel: "later-example" }]);
  expect(later.effects).toEqual(expect.arrayContaining([{ code: "subagent-all-models" }, { code: "antigravity-cli" }, { code: "antigravity-skip-permissions" }]));
  await f.save(later);
  const deleteExternal = { kind: "rows", field: "subagents.models", rows: [{ handle: (await rows("subagents.models"))[0]!.handle, cells: {} }] } as const;
  const review = (edits: readonly SettingsV2Edit[]) => f.review({ kind: "edit", basic: [], edits }, HELPERS, true, true);
  expect(await review([deleteExternal])).toMatchObject({ kind: "blocked" }); // no dormant external mode
  const beforeRemoving = await f.text();
  await f.save(await review([deleteExternal, { kind: "rows", field: "subagents.definitions", rows: [
    { handle: (await rows("subagents.definitions"))[0]!.handle, cells: { antigravityMode: null } },
  ] }]));
  const undoRemoval = await f.review({ kind: "undo" }, HELPERS, true, true);
  expect(undoRemoval.effects).toEqual(expect.arrayContaining([{ code: "subagent-all-models" }, { code: "antigravity-cli" }, { code: "antigravity-skip-permissions" }]));
  await f.save(undoRemoval);
  expect(await f.text()).toBe(beforeRemoving);
  const authored = await f.file();
  const unrelated = await f.review({ kind: "edit", edits: [], basic: [{ kind: "set", field: "runtime.maxTurns", value: 80 }] }, HELPERS);
  expect(unrelated.effects).not.toContainEqual({ code: "subagent-all-models" });
  await f.save(unrelated);
  expect((await f.file()).subagents).toEqual(authored.subagents);
});

it("reviews the configured default and otherwise refuses blind edits or inverse writes", async () => {
  const savedRole = profile("reviewer", { model: "@choices", modelChoices: "@all", defaultModel: "local" });
  const f = await fixture({ subagents: { enabled: true, models: [{ name: "local", model }], definitions: [savedRole] } });
  const opts = { helpers: true, antigravity: true, subagentAllModels: true, subagentAgentDefault: true };
  const snapshot = () => f.service.v2.read("delegation", opts);
  const fields = (view: Awaited<ReturnType<typeof snapshot>>) => view.fields.filter(({ id }) => id === "subagents.definitions" || id === "subagents.models");
  const field = fields(await snapshot())[0]!.saved;
  if (field.state !== "value") throw new Error(field.state);
  const handle = (field.value as readonly { handle: string }[])[0]!.handle;
  const edit = (cells: Record<string, string | readonly string[]>): SettingsV2Intent => ({ kind: "edit", basic: [], edits: [{ kind: "rows", field: "subagents.definitions", rows: [{ handle, cells }] }] });
  const choose = edit({ defaultModel: SUBAGENT_AGENT_DEFAULT });
  await expect(f.review(choose, HELPERS, true, true)).rejects.toMatchObject({ code: "agent_settings_invalid" });
  expect(await f.review(choose, ["delegation"], true, true, true)).toMatchObject({ kind: "blocked" });
  const reviewed = await f.review(choose, HELPERS, true, true, true);
  expect(reviewed).toMatchObject({ kind: "ready", effects: expect.arrayContaining([{ code: "delegation-model-changed" }, { code: "subagent-all-models" }]) });
  await f.save(reviewed);
  const markerConfig = await f.file();
  expect(markerConfig.subagents.definitions).toEqual([{ ...savedRole, defaultModel: SUBAGENT_AGENT_DEFAULT }]);
  expect(await snapshot()).toMatchObject({ subagentAgentDefault: true });
  const older = await f.service.v2.read("delegation", { ...opts, subagentAgentDefault: false });
  expect(older).not.toHaveProperty("subagentAgentDefault");
  expect(fields(older).map(({ saved }) => saved.state)).toEqual(["invalid", "invalid"]);
  expect(helpersInverseRefused(markerConfig, JSON.parse(f.original), true)).toBe(true);
  expect(helpersInverseRefused(JSON.parse(f.original), markerConfig, true, true, true)).toBe(true);
  expect(await f.review({ kind: "undo" }, HELPERS, true, true)).toMatchObject({ kind: "blocked", issues: [{ code: "undo-unavailable" }] });

  const basic = { kind: "set", field: "runtime.model.context1M", value: true } as const;
  const changeContext = { kind: "edit", edits: [], basic: [basic] } as const;
  const legacy = await f.service.read();
  expect(await f.service.preview({ version: 1, revision: legacy.revision, process: legacy.process, intent: { kind: "edit", edits: [basic] } })).toMatchObject({ kind: "blocked" });
  expect(await f.review(changeContext, HELPERS, true, true)).toMatchObject({ kind: "blocked" });
  const contextPlan = await f.review(changeContext, HELPERS, true, true, true);
  expect(contextPlan).toMatchObject({ kind: "ready", effects: expect.arrayContaining([{ code: "delegation-model-changed" }]) });
  await f.save(contextPlan);
  const contextConfig = await f.file();
  expect(contextConfig.runtime.model).toEqual({ model, context1M: true });
  expect(helpersInverseRefused(contextConfig, markerConfig, true)).toBe(true);
  expect((await f.service.read()).undo).toBe("invalid");
  expect(await f.review({ kind: "undo" }, HELPERS, true, true)).toMatchObject({ kind: "blocked" });
  await f.save(await f.review({ kind: "undo" }, HELPERS, true, true, true));
  expect(await f.file()).toEqual(markerConfig);
  const current = fields(await snapshot())[0]!.saved;
  if (current.state !== "value") throw new Error(current.state);
  const narrowing: SettingsV2Intent = { kind: "edit", basic: [], edits: [{ kind: "rows", field: "subagents.definitions", rows: [
    { handle: (current.value as readonly { handle: string }[])[0]!.handle, cells: { modelChoices: ["local"] } },
  ] }] };
  expect(await f.review(narrowing, HELPERS, true, true, true)).toMatchObject({ kind: "blocked" });
  const unrelated = await f.review({ kind: "edit", edits: [], basic: [{ kind: "set", field: "runtime.maxTurns", value: 80 }] }, HELPERS, true, true);
  expect(unrelated).toMatchObject({ kind: "ready" });
  await f.save(unrelated);
  expect((await f.file()).subagents).toEqual(markerConfig.subagents);
});

it("discloses future external sharing and reattests an unchanged instruction file on a fixed-to-all change", async () => {
  const { prompt: _prompt, ...role } = profile(" reviewer ", { model: "@choices", modelChoices: ["local", "outside"], defaultModel: "local",
    shareWithAntigravity: true, antigravityMode: "skip-permissions", promptPath: "instructions.md" });
  const f = await fixture({ subagents: { enabled: true, models: [{ name: "local", model },
    { name: "outside", model: "@antigravity-cli", antigravityModel: "example-model" }], definitions: [role] } });
  const snapshot = await f.service.v2.read("delegation", { helpers: true, antigravity: true, subagentAllModels: true });
  const rows = snapshot.fields.find(({ id }) => id === "subagents.definitions")!.saved;
  if (rows.state !== "value") throw new Error(rows.state);
  const handle = (rows.value as readonly { handle: string }[])[0]!.handle;
  const review = () => f.review({ kind: "edit", basic: [], edits: [{ kind: "rows", field: "subagents.definitions", rows: [{ handle, cells: { modelChoices: "@all", shareWithAntigravity: null } }] }] }, HELPERS, true, true);
  expect(await review()).toMatchObject({ kind: "blocked", issues: [{ code: "unsafe-path" }] });
  await writeFile(join(f.cwd, "instructions.md"), "Check the fictional example.", { mode: 0o600 });
  const reviewed = await review();
  expect(reviewed).toMatchObject({ kind: "ready", effects: expect.arrayContaining([{ code: "subagent-all-models" }, { code: "antigravity-cli" }, { code: "antigravity-skip-permissions" }]) });
  await writeFile(join(f.cwd, "instructions.md"), "Different fictional instructions.", { mode: 0o600 });
  await expect(f.save(reviewed)).rejects.toMatchObject({ code: "agent_settings_conflict" });
  expect(await f.text()).toBe(f.original);
});
