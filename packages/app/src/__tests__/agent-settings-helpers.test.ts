import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { parseSettingsV2Preview, parseSettingsV2Snapshot, type SettingsV2Edit, type SettingsV2Group, type SettingsV2Intent, type SettingsV2Preview } from "@mono-agent/channel-operator";
import { resolveConfiguredProviders, resolveJsonMonoAgentConfig } from "@mono-agent/config";
import { probes } from "./settings-probe-recorder.js";
import { trustedTestScratch } from "./trusted-test-scratch.js";
import { buildProviderModelCatalog } from "../providers/provider-model-catalog.js";
import { configuredRuntimeModels } from "../composition/runtime-routes.js";
import { inspectEffectiveSandboxBoundary } from "../service/sandbox/effective-sandbox.js";
import { createAgentSettingsService } from "../setup/agent-settings.js";
import { helpersInverseRefused, usesHelperSemantics, type LoadedBackground } from "../setup/settings-helpers.js";
import { loadedBackground } from "../host/app-controller-channels.js";

const roots: string[] = [];
afterEach(async () => {
  expect(probes.splice(0)).toEqual([]);
  await Promise.all(roots.splice(0).map((cwd) => rm(cwd, { force: true, recursive: true })));
});
const model = "openai-codex:gpt-6.1-terra";
const HELPERS: readonly SettingsV2Group[] = ["delegation", "tools", "sandbox", "helpers"];
const profile = (name: string, extra: Record<string, unknown> = {}) => ({ name, description: `${name} work.`, prompt: "Work carefully.", ...extra });

async function fixture(extra: Record<string, unknown> = {}, loaded?: LoadedBackground) {
  const cwd = trustedTestScratch(".helpers-settings-"); roots.push(cwd);
  const configPath = join(cwd, "mono-agent.config.json");
  const config = { runtime: { model }, context: { identityPath: "IDENTITY.md" }, tools: { allowedTools: ["*"] }, ...extra };
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await writeFile(join(cwd, "IDENTITY.md"), "# Atlas\n", { mode: 0o600 });
  const resolved = resolveJsonMonoAgentConfig({ cwd, json: config });
  const catalog = buildProviderModelCatalog({ configuredRoutes: configuredRuntimeModels(resolved.runtime), providers: resolveConfiguredProviders(resolved).entries });
  const service = createAgentSettingsService({ cwd, configPath, env: { HOME: cwd, PATH: cwd }, loaded: resolved, catalog, provenance: async () => "Fixture", routeInputsKnown: true,
    ...(loaded === undefined ? {} : { readBackground: () => loaded }),
    log: vi.fn(), policy: { desktopHome: cwd, desktopSupported: false, getuid: () => process.getuid!(), sandboxBoundary: inspectEffectiveSandboxBoundary } });
  const review = async (intent: SettingsV2Intent, groups?: readonly SettingsV2Group[]) => {
    const { version, process, revision } = await service.v2.read("delegation");
    return parseSettingsV2Preview(await service.v2.preview({ version, process, revision, intent, ...(groups === undefined ? {} : { groups }) }));
  };
  const edit = (edits: readonly SettingsV2Edit[], groups: readonly SettingsV2Group[] | undefined = HELPERS) => review({ kind: "edit", basic: [], edits }, groups);
  const save = async (plan: SettingsV2Preview) => {
    if (plan.kind !== "ready") throw new Error(`Not ready: ${JSON.stringify(plan.issues)}`);
    return service.v2.save({ version: 2, process: plan.process, receipt: plan.receipt, confirmed: true });
  };
  const file = async () => JSON.parse(await readFile(configPath, "utf8")) as Record<string, any>;
  return { service, review, edit, save, file, cwd };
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
