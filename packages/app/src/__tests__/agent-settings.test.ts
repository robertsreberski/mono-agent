import { chmod, link, symlink, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resolveConfiguredProviders, resolveJsonMonoAgentConfig, type MonoAgentConfigJson } from "@mono-agent/config";
import { parseAgentSettingsSnapshot, type AgentSettingsEdit, type AgentSettingsIntent, type AgentSettingsPreview } from "@mono-agent/channel-operator";
import { createAgentSettingsService } from "../setup/agent-settings.js";
import { createCapabilityActionsService } from "../setup/capability-actions.js";
import { buildProviderModelCatalog } from "../providers/provider-model-catalog.js";
import { configuredRuntimeModels } from "../composition/runtime-routes.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((cwd) => rm(cwd, { recursive: true, force: true }))); });
const model = "openai-codex:gpt-6.1-terra";
const fallback = "openai-codex:gpt-6.1-sol";
async function fixture(extra: Partial<MonoAgentConfigJson> = {}, discoveredModels?: NonNullable<Parameters<typeof buildProviderModelCatalog>[0]>["discoveredModels"]) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "settings-fixture-"))); roots.push(cwd);
  const configPath = join(cwd, "mono-agent.config.json");
  const config = { runtime: { model }, context: { identityPath: "IDENTITY.md" }, tools: { allowedTools: ["Read"] }, ...extra };
  const bytes = `\n${JSON.stringify(config)}\r\n`;
  await writeFile(configPath, bytes);
  await writeFile(join(cwd, "IDENTITY.md"), "# Atlas\n");
  const loaded = resolveJsonMonoAgentConfig({ cwd, json: config });
  const catalog = buildProviderModelCatalog({ configuredRoutes: configuredRuntimeModels(loaded.runtime), providers: resolveConfiguredProviders(loaded).entries, ...(discoveredModels === undefined ? {} : { discoveredModels }) });
  let time = Date.now();
  const owners = { cwd, configPath, env: {}, loaded, catalog, provenance: async () => "Fixture", routeInputsKnown: true, now: () => time, log: vi.fn() };
  const service = createAgentSettingsService(owners);
  const preview = async (intent: AgentSettingsIntent) => {
    const { version, process, revision } = await service.read();
    return service.preview({ version, process, revision, intent });
  };
  const save = (p: AgentSettingsPreview) => {
    if (p.kind !== "ready") throw new Error(`Not ready: ${JSON.stringify(p.issues)}`);
    return service.save({ version: 1, process: p.process, receipt: p.receipt, confirmed: true });
  };
  const edit = (edits: AgentSettingsEdit[]) => preview({ kind: "edit", edits });
  return { service, save, preview, edit, configPath, cwd, config, bytes, owners, expire: () => { time += 5 * 60_000; } };
}
it("reviews default, explicit zero, fractional ratio, duration and None without writing; saves sparse values and restores exact bytes", async () => {
  const f = await fixture({ agent: { name: "Atlas" } });
  const first = parseAgentSettingsSnapshot(await f.service.read());
  expect(first.fields.find(({ id }) => id === "runtime.compaction.maxInputTokens")?.hint).toMatchObject({ defaultLabel: "400,000 tokens", defaultValue: 400_000 });
  const plan = await f.edit([
    { kind: "unset", field: "agent.name" }, { kind: "set", field: "runtime.effort", value: "none" },
    { kind: "set", field: "runtime.retry.backoffMs", value: 0 }, { kind: "set", field: "runtime.compaction.triggerRatio", value: 0.88376 },
    { kind: "set", field: "runtime.session.idleTimeoutMs", value: 60001 }, { kind: "set", field: "runtime.compaction.maxInputTokens", value: 0 },
  ]);
  expect((await readdir(f.cwd)).sort()).toEqual(["IDENTITY.md", "mono-agent.config.json"]);
  expect(plan).toMatchObject({ kind: "ready", warnings: [], changes: expect.arrayContaining([{ field: "agent.name", before: { state: "value", value: "Atlas" }, after: { state: "unset" } }]) });
  expect(await f.save(plan)).toMatchObject({ kind: "saved", apply: "next-start" });
  const saved = await f.service.read();
  expect(saved.undo).toBe("eligible");
  expect(saved.fields.find(({ id }) => id === "runtime.retry.backoffMs")).toMatchObject({ saved: { state: "value", value: 0 }, loaded: { state: "value", value: 1000 } });
  expect(JSON.parse(await readFile(f.configPath, "utf8"))).toMatchObject({ agent: {}, runtime: { effort: "none", retry: { backoffMs: 0 }, compaction: { maxInputTokens: 0, triggerRatio: 0.88376 }, session: { idleTimeoutMs: 60001 } } });
  const priorBackup = await readFile(`${f.configPath}.bak`);
  expect(await f.edit([{ kind: "set", field: "runtime.effort", value: "none" }])).toMatchObject({ kind: "no-op" });
  expect(await readFile(`${f.configPath}.bak`)).toEqual(priorBackup);
  expect(await f.save(await f.preview({ kind: "undo" }))).toMatchObject({ kind: "undone" });
  expect(await f.service.read()).toMatchObject({ undo: "missing" });
  expect(await readFile(f.configPath, "utf8")).toBe(f.bytes);
});
it("reorders raw routes with untouched metadata; rejects duplicate, stale and incompatible choices", async () => {
  const a = { model: `pi:${fallback}`, context1M: false, attempts: 2, effort: "none" } as const;
  const b = { model: "anthropic:claude-fable-5", effort: "medium" } as const;
  const f = await fixture({ runtime: { model, fallbacks: [a, b] } });
  const snapshot = await f.service.read();
  const list = snapshot.fields.find((field) => field.id === "runtime.fallbacks")?.saved;
  if (list?.state !== "value") throw new Error("Missing rows");
  expect(await f.edit([{ kind: "routes", field: "runtime.fallbacks", rows: [{ model: `pi:${model}` }] }])).toMatchObject({ kind: "blocked", issues: [{ code: "duplicate-model", field: "runtime.fallbacks", row: 0 }] });
  expect(await f.edit([{ kind: "routes", field: "runtime.fallbacks", rows: [{ handle: list.value[1]!.handle!, context1M: false }] }])).toMatchObject({ kind: "blocked", issues: [{ code: "context-unsupported" }] });
  await f.save(await f.edit([{ kind: "routes", field: "runtime.fallbacks", rows: [{ handle: list.value[1]!.handle! }, { handle: list.value[0]!.handle! }] }]));
  const disk = JSON.parse(await readFile(f.configPath, "utf8"));
  expect(disk.runtime.fallbacks).toEqual([b, a]);
  expect(await f.edit([{ kind: "routes", field: "runtime.fallbacks", rows: [{ handle: list.value[0]!.handle! }] }])).toMatchObject({ kind: "blocked", issues: [{ code: "unknown-row" }] });
  await writeFile(f.configPath, JSON.stringify({ ...disk, providers: { "anthropic": { maxAdvertisedModels: 1 } } }));
  expect(await f.service.read()).toMatchObject({ catalog: "stale" });
  expect(await f.edit([{ kind: "set", field: "runtime.model", value: fallback }])).toMatchObject({ kind: "blocked", issues: expect.arrayContaining([{ code: "catalog-stale", field: "runtime.model" }]) });
});
it("fences exact source revision, expiry, process, service and changing dependencies", async () => {
  const f = await fixture();
  const edits = [{ kind: "set", field: "agent.name", value: "Grove" }] as const;
  const snapshot = await f.service.read();
  await expect(createAgentSettingsService(f.owners).preview({ ...snapshotEnvelope(snapshot), intent: { kind: "edit", edits } })).rejects.toMatchObject({ code: "agent_settings_conflict" });
  await expect(f.service.preview({ ...snapshotEnvelope(snapshot), process: { ...snapshot.process, pid: snapshot.process.pid + 1 }, intent: { kind: "edit", edits } })).rejects.toMatchObject({ code: "agent_settings_conflict" });
  const stale = await f.edit([...edits]);
  await writeFile(f.configPath, `${f.bytes} `);
  await expect(f.save(stale)).rejects.toMatchObject({ code: "agent_settings_conflict" });
  const expired = await f.edit([...edits]); f.expire();
  await expect(f.save(expired)).rejects.toMatchObject({ code: "agent_settings_expired" });
  const drift = await f.edit([...edits]);
  await writeFile(join(f.cwd, "IDENTITY.md"), "# Different fixture\n");
  await expect(f.save(drift)).rejects.toMatchObject({ code: "agent_settings_conflict" });
  expect(await readFile(f.configPath, "utf8")).toBe(`${f.bytes} `);
});
function snapshotEnvelope({ version, process, revision }: Awaited<ReturnType<ReturnType<typeof createAgentSettingsService>["read"]>>) { return { version, process, revision }; }
it("does not import plugin modules or invoke factories in review, save, or Undo", async () => {
  const markerName = "__fixture_settings_plugin_called";
  const code = `globalThis.${markerName} = "imported"; export default () => { globalThis.${markerName} = "factory"; throw new Error("fixture"); };`;
  const f = await fixture({ channels: { plugins: [{ id: "fixture-plugin", package: `data:text/javascript,${encodeURIComponent(code)}` }] } });
  await f.save(await f.edit([{ kind: "set", field: "agent.name", value: "Grove" }]));
  await f.save(await f.preview({ kind: "undo" }));
  expect(Reflect.get(globalThis, markerName)).toBeUndefined();
  expect(await readFile(f.configPath, "utf8")).toBe(f.bytes);
});
it("refuses an Undo after the reviewed raw backup changed and uses the legacy writer's one slot", async () => {
  const f = await fixture();
  const v1 = createCapabilityActionsService({ cwd: f.cwd, configPath: f.configPath, env: {} }, { runtimeProvenanceDetail: f.owners.provenance, log: f.owners.log });
  const p = await v1.preview({ action: "memory-lite", process: (await f.service.read()).process });
  await v1.save({ action: p.action, process: p.process, expectedVersion: p.expectedVersion, confirmed: true });
  const review = async () => {
    const { version, process, revision } = await f.service.v2.read("delegation");
    const undo = await f.service.v2.preview({ version, process, revision, intent: { kind: "undo" } });
    if (undo.kind !== "ready") throw new Error(`Not ready: ${JSON.stringify(undo.issues)}`);
    return () => f.service.v2.save({ version, process, receipt: undo.receipt, confirmed: true });
  };
  const undo = await review();
  const old = await readFile(`${f.configPath}.bak`, "utf8");
  await writeFile(`${f.configPath}.bak`, `${old} `);
  await expect(undo()).rejects.toMatchObject({ code: "agent_settings_conflict" });
  await (await review())();
  expect(await readFile(f.configPath, "utf8")).toBe(f.bytes);
});

it("keeps oversized authored routes intact while independent fields remain editable", async () => {
  const fallbacks = Array.from({ length: 33 }, (_, i) => ({ model: `lab:synthetic-${i}`, attempts: 2 }));
  const f = await fixture({ runtime: { model, fallbacks }, providers: { lab: { type: "openai_compat", baseUrl: "http://127.0.0.1:23456" } } });
  const snapshot = await f.service.read();
  expect(snapshot.fields.find(({ id }) => id === "runtime.fallbacks")).toMatchObject({ availability: "too-many-routes", saved: { state: "unknown" }, count: 33 });
  expect(await f.edit([{ kind: "unset", field: "runtime.fallbacks" }])).toMatchObject({ kind: "blocked", issues: [{ code: "too-many-routes", field: "runtime.fallbacks" }] });
  await f.save(await f.edit([{ kind: "set", field: "agent.name", value: "Grove" }]));
  expect(JSON.parse(await readFile(f.configPath, "utf8")).runtime.fallbacks).toEqual(fallbacks);
});

it("refuses a name shared by another entry's alias without changing retained resolution", async () => {
  const f = await fixture({ providers: { lab: { type: "openai_compat", baseUrl: "http://127.0.0.1:23456", models: [{ name: "alpha", alias: "beta" }, { name: "beta" }] } } });
  const blocked = await f.edit([{ kind: "set", field: "runtime.model", value: "lab:beta" }]);
  expect(blocked).toMatchObject({ kind: "blocked", issues: [{ code: "model-ambiguous", field: "runtime.model" }] });
  expect(await readFile(f.configPath, "utf8")).toBe(f.bytes);
  expect(await f.edit([{ kind: "set", field: "runtime.model", value: "lab:alpha" }])).toMatchObject({ kind: "ready" });
  const shared = await fixture({ providers: { lab: { type: "openai_compat", baseUrl: "http://127.0.0.1:23456", models: [{ name: "alpha", alias: "shared" }, { name: "beta", alias: "shared" }] } } });
  expect(await shared.edit([{ kind: "set", field: "runtime.model", value: "lab:shared" }])).toMatchObject({ kind: "blocked", issues: [{ code: "model-ambiguous", field: "runtime.model" }] });
});

it("can unset an inapplicable authored timezone but cannot set a replacement while rollover is off", async () => {
  const f = await fixture({ runtime: { model, session: { rollover: "none", rolloverTimezone: "Etc/UTC" } } });
  expect(await f.edit([{ kind: "set", field: "runtime.session.rolloverTimezone", value: "America/Chicago" }])).toMatchObject({ kind: "blocked", issues: [{ code: "inapplicable" }] });
  await f.save(await f.edit([{ kind: "unset", field: "runtime.session.rolloverTimezone" }]));
  expect(JSON.parse(await readFile(f.configPath, "utf8")).runtime.session).toEqual({ rollover: "none" });
});

it("reports unsafe sources as unavailable on read, without a save message", async () => {
  const f = await fixture();
  await chmod(f.cwd, 0o770);
  await expect(f.service.read()).rejects.toMatchObject({ code: "agent_settings_unavailable", message: "Agent settings are unavailable. Refresh to try again." });
  await chmod(f.cwd, 0o700);
  await link(f.configPath, join(f.cwd, "hard-link.json"));
  await expect(f.service.read()).rejects.toMatchObject({ code: "agent_settings_unavailable" });
  await unlink(join(f.cwd, "hard-link.json"));
  await expect(f.service.read()).resolves.toMatchObject({ version: 1 });
  await symlink(f.cwd, join(f.cwd, "linked"));
  const linked = createAgentSettingsService({ ...f.owners, configPath: join(f.cwd, "linked", "mono-agent.config.json") });
  await expect(linked.read()).rejects.toMatchObject({ code: "agent_settings_unavailable" });
});

it("admits frozen zero-config models only on a discovered provider already in the durable chain", async () => {
  const f = await fixture({ runtime: { model: "ollama:atlas" } }, [
    { ref: "ollama:atlas", providerId: "ollama", label: "Atlas" },
    { ref: "ollama:grove", providerId: "ollama", label: "Grove" },
    { ref: "lmstudio:harbor", providerId: "lmstudio", label: "Harbor" },
  ]);
  expect(await f.service.read()).toMatchObject({ eligibleProviders: ["ollama"] });
  expect(await f.edit([{ kind: "set", field: "runtime.model", value: "lmstudio:harbor" }])).toMatchObject({ kind: "blocked", issues: [{ code: "model-unavailable", field: "runtime.model" }] });
  expect(await f.edit([{ kind: "set", field: "runtime.model", value: "ollama:missing" }])).toMatchObject({ kind: "blocked", issues: [{ code: "model-unavailable", field: "runtime.model" }] });
  await f.save(await f.edit([{ kind: "set", field: "runtime.model", value: "ollama:grove" }]));
  expect(JSON.parse(await readFile(f.configPath, "utf8")).runtime.model).toBe("ollama:grove");
  await f.save(await f.preview({ kind: "undo" }));
  expect(await readFile(f.configPath, "utf8")).toBe(f.bytes);
});
