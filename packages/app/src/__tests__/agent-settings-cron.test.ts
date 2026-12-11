import { probes } from "./settings-probe-recorder.js";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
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
import { cronActionRequestHash, inspectCronControlStore, openCronControlStore, type CronControlInspection } from "../cron/cron-control-store.js";
import { cronDestinationLabel, cronDestinations } from "../setup/settings-cron-policy.js";
import { trustedTestScratch } from "./trusted-test-scratch.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((cwd) => rm(cwd, { force: true, recursive: true }))); });

const model = "openai-codex:gpt-6.1-terra";
const brief = { id: "morning-brief", expression: "0 7 * * 1-5", timezone: "Europe/Rome", prompt: "Summarize the Harbor news for Morgan." };
const seed = { id: "seed-order", expression: "0 10 1 * *", prompt: "Check the seed order.", enabled: true, preflight: ["node", "scripts/check-harvest.js"] };
const chat = "telegram:-1001234500011";
const GROUPS: readonly SettingsV2Group[] = ["telegram", "slack", "webhook", "openai-api", "cron"];

interface Options {
  readonly cron?: SettingsJson;
  readonly env?: Record<string, string>;
  readonly folder?: Readonly<Record<string, string>>;
  readonly inspect?: () => Promise<CronControlInspection>;
  readonly destinations?: readonly NotifyDestination[] | (() => Promise<readonly NotifyDestination[]>);
  readonly durable?: "unreadable";
}
async function fixture(options: Options = {}) {
  const cwd = trustedTestScratch(".worklab-b3b2a-"); roots.push(cwd);
  const configPath = join(cwd, "mono-agent.config.json");
  const config = { runtime: { model }, context: { identityPath: "IDENTITY.md" }, ...(options.cron === undefined ? {} : { cron: options.cron }) };
  await writeFile(configPath, `${JSON.stringify(config)}\n`, { mode: 0o600 });
  await writeFile(join(cwd, "IDENTITY.md"), "# Atlas\n", { mode: 0o600 });
  if (options.folder) {
    await mkdir(join(cwd, "cron"), { mode: 0o700 });
    for (const [name, text] of Object.entries(options.folder)) await writeFile(join(cwd, "cron", name), text, { mode: 0o600 });
  }
  const loaded = resolveJsonMonoAgentConfig({ cwd, json: config as SettingsJson });
  const catalog = buildProviderModelCatalog({ configuredRoutes: configuredRuntimeModels(loaded.runtime), providers: resolveConfiguredProviders(loaded).entries });
  const env = { HOME: cwd, PATH: cwd, ...options.env };
  const destinations = options.destinations;
  const readNotifyDestinations = vi.fn(typeof destinations === "function" ? destinations : async () => destinations ?? [{ conversationId: chat, channelId: "telegram", fromAllowlist: true }]);
  const service = createAgentSettingsService({ cwd, configPath, env, loaded, catalog, provenance: async () => "Fixture", routeInputsKnown: true, readNotifyDestinations,
    ...(options.durable === "unreadable" ? { readDurableEnvironment: async () => { throw new Error("fictional unreadable dotenv"); } } : {}),
    log: vi.fn(), policy: { desktopHome: cwd, desktopSupported: false, getuid: () => process.getuid!(),
      ...(options.inspect === undefined ? {} : { inspectCronControl: options.inspect }),
      sandboxBoundary: async (config) => effectiveSandboxBoundary({ config, posture: { kind: "inactive", suppressSyntheticSandbox: false, retainedRoots: false, requiresPiNative: false, unsafeAllowUnprotectedState: false }, protectedRoots: [], registeredRootCount: 0 }) } });
  const read = async (headerGroups = true) => parseSettingsV2Snapshot(await service.v2.read(headerGroups ? "cron" : "delegation"));
  const review = async (intent: SettingsV2Intent, groups: readonly SettingsV2Group[] | undefined = GROUPS) => {
    const { version, process, revision } = await read();
    return parseSettingsV2Preview(await service.v2.preview({ version, process, revision, intent, ...(groups === undefined ? {} : { groups }) }));
  };
  const jobs = async (rows: readonly SettingsV2RowEdit[], groups?: readonly SettingsV2Group[]) =>
    review({ kind: "edit", basic: [], edits: [{ kind: "rows", field: "cron.jobs", rows } satisfies SettingsV2Edit] }, groups);
  const saved = async () => {
    const field = (await read()).fields.find(({ id }) => id === "cron.jobs")!;
    return field.saved.state === "value" ? field.saved.value as readonly SettingsV2Row[] : [];
  };
  const save = async (plan: SettingsV2Preview) => {
    if (plan.kind !== "ready") throw new Error(`Not ready: ${JSON.stringify(plan.issues)}`);
    return service.v2.save({ version: 2, process: plan.process, receipt: plan.receipt, confirmed: true });
  };
  const file = async () => JSON.parse(await readFile(configPath, "utf8")) as SettingsJson;
  return { cwd, configPath, service, read, review, jobs, saved, save, file, readNotifyDestinations };
}
const keep = (rows: readonly SettingsV2Row[]) => rows.map(({ handle }) => ({ handle, cells: {} }));
const ready = { kind: "ready" } as const;
const known = (paused: Record<string, boolean>): CronControlInspection => ({ status: "ready", overrides: new Map(Object.entries(paused)) });

describe("Scheduled jobs in Capabilities", () => {
  it("projects sources, preflight presence, Automations state and loaded destinations without reading prompts or commands", async () => {
    const f = await fixture({ cron: { jobs: [brief, { ...seed, notify: true }] }, inspect: async () => known({ "seed-order": false, "weekly-digest": true, retired: false }),
      folder: { "weekly-digest.md": "---\nexpression: 0 9 * * 1\npreflight: [\"node\",\"folder-check.js\"]\n---\nPrivate folder prompt body" } });
    const snapshot = await f.read();
    const [first, second] = await f.saved();
    expect(first).toMatchObject({ cells: { id: "morning-brief", timezone: "Europe/Rome", prompt: { bytes: Buffer.byteLength(brief.prompt) } } });
    expect(first!.preflight).toBeUndefined();
    expect(second).toMatchObject({ preflight: true, cells: { id: "seed-order", notify: true } });
    expect(JSON.stringify(second)).not.toContain("check-harvest");
    expect(snapshot.cron).toEqual({ list: "config", rows: [{ source: "folder", id: "weekly-digest", file: "weekly-digest.md", expression: "0 9 * * 1", timezone: "UTC", enabled: true }],
      control: { state: "known", paused: ["seed-order"], resumed: ["weekly-digest"] },
      destinations: [{ value: chat, label: "Telegram · -1001234500011" }, { value: "web:new", label: "New web conversation" }],
      inherited: { value: chat, label: "Telegram · -1001234500011" } });
    expect(JSON.stringify(snapshot)).not.toMatch(/Private folder prompt|folder-check|Morgan/u);
    // Another read is never an older console's: the group is new in the claim.
    expect(f.service.v2.groups).toContain("cron");
  });

  it("says when the pause state or the destination list is unknown, and caps the list", async () => {
    const degraded = await fixture({ cron: { jobs: [brief] }, inspect: async () => ({ status: "degraded", reason: "fictional corruption" }), destinations: async () => { throw new Error("not loaded"); } });
    expect((await degraded.read()).cron).toMatchObject({ control: { state: "unknown" }, destinations: "unknown" });
    expect(JSON.stringify(await degraded.read())).not.toContain("fictional corruption");
    const initializing = await fixture({ cron: { jobs: [brief] }, inspect: async () => ({ status: "initializing" }) });
    expect((await initializing.read()).cron?.control).toEqual({ state: "unknown" });
    const many = Array.from({ length: 64 }, (_, i) => ({ conversationId: `telegram:-10012345000${String(i).padStart(2, "0")}`, channelId: "telegram" }));
    expect(cronDestinations(many)).toEqual({ destinations: "collection-too-large" });
    expect(cronDestinations(many.slice(0, 63)).destinations).toHaveLength(64);
    expect(cronDestinations(many.slice(0, 2)).inherited).toBeUndefined();
    expect(cronDestinationLabel("slack:C0HARBOR")).toBe("Slack · C0HARBOR");
    const capped = await fixture({ cron: { jobs: [brief] }, destinations: many });
    const [row] = await capped.saved();
    expect(await capped.jobs([{ handle: row!.handle, cells: { notify: true, notifyConversationId: many[0]!.conversationId } }]))
      .toMatchObject({ kind: "blocked", issues: [{ code: "collection-too-large", field: "cron.jobs" }] });
  });

  it("keeps the environment list in charge: config rows stay but are read-only", async () => {
    const env = { MONO_AGENT_CRON_JOBS_JSON: JSON.stringify([{ id: "backup-check", expression: "15 2 * * *", prompt: "Back up Atlas." }]) };
    const f = await fixture({ cron: { jobs: [brief] }, env });
    const snapshot = await f.read();
    expect(snapshot.fields.find(({ id }) => id === "cron.jobs")).toMatchObject({ environment: "MONO_AGENT_CRON_JOBS_JSON", unavailable: { code: "environment" },
      saved: { state: "value", value: [{ cells: { id: "morning-brief" } }] } });
    expect(snapshot.cron).toMatchObject({ list: "environment", rows: [{ source: "environment", id: "backup-check", expression: "15 2 * * *" }] });
    expect(JSON.stringify(snapshot)).not.toContain("Back up Atlas");
    expect(await f.jobs([...keep(await f.saved()), { cells: { ...brief, id: "harbor-digest" } }])).toMatchObject({ kind: "blocked", issues: [{ code: "environment", field: "cron.jobs" }] });
  });

  it("refuses list edits when the environment the next start reads cannot be verified", async () => {
    const f = await fixture({ cron: { jobs: [brief] }, durable: "unreadable" });
    expect((await f.read()).fields.find(({ id }) => id === "cron.jobs")).toMatchObject({ unavailable: { code: "durable-env-unavailable" } });
    expect(await f.jobs([...keep(await f.saved()), { cells: { ...brief, id: "harbor-digest" } }])).toMatchObject({ kind: "blocked", issues: [{ code: "durable-env-unavailable", field: "cron.jobs" }] });
  });

  it("shows the older single-job fields as one locked row and refuses list rows while they are in effect", async () => {
    const f = await fixture({ cron: { enabled: true, expression: "0 7 * * *", prompt: "Legacy Harbor brief.", preflight: ["node", "check.js"] } });
    const snapshot = await f.read();
    expect(snapshot.fields.find(({ id }) => id === "cron.jobs")).toMatchObject({ saved: { state: "unset" }, unavailable: { code: "cron-legacy" } });
    expect(snapshot.cron).toMatchObject({ list: "legacy", rows: [{ source: "legacy", id: "default", expression: "0 7 * * *", enabled: true, preflight: true }] });
    expect(await f.jobs([{ cells: brief }])).toMatchObject({ kind: "blocked", issues: [{ code: "cron-legacy", field: "cron.jobs" }] });
  });

  it("never authors an empty list, refuses an unsafe reveal and keeps explicit empties", async () => {
    const f = await fixture({ cron: { jobs: [brief] } });
    await f.save(await f.jobs([]));
    expect((await f.file()).cron).toEqual({});
    const revealing = await fixture({ cron: { jobs: [brief], expression: "0 7 * * *", prompt: "Legacy Harbor brief." } });
    expect(await revealing.jobs([])).toMatchObject({ kind: "blocked", issues: [{ code: "cron-legacy-revealed", field: "cron.jobs" }] });
    const empty = await fixture({ cron: { jobs: [], expression: "0 7 * * *", prompt: "Legacy Harbor brief." }, env: { MONO_AGENT_TELEGRAM_GROUP_MODE: "any" } });
    expect((await empty.read()).cron?.list).toBe("config");
    await empty.save(await empty.review({ kind: "edit", basic: [{ kind: "set", field: "agent.name", value: "Atlas" }], edits: [] }));
    expect((await empty.file()).cron).toEqual({ jobs: [], expression: "0 7 * * *", prompt: "Legacy Harbor brief." });
    const added = await empty.jobs([{ cells: brief }]);
    expect(added).toMatchObject(ready);
    await empty.save(added);
    // The list now hides the single-job fields again; removing its last row would reveal them.
    expect(await empty.jobs([])).toMatchObject({ kind: "blocked", issues: [{ code: "cron-legacy-revealed" }] });
  });

  it("fixes the job ID once saved, validates new rows and refuses duplicates even when disabled or in the folder", async () => {
    const f = await fixture({ cron: { jobs: [brief, { ...seed, enabled: false }] }, folder: { "weekly-digest.md": "---\nexpression: 0 9 * * 1\n---\nDigest" } });
    const rows = await f.saved();
    expect(await f.jobs([{ handle: rows[0]!.handle, cells: { id: "renamed" } }, ...keep(rows.slice(1))])).toMatchObject({ kind: "blocked", issues: [{ code: "invalid-value", field: "cron.jobs" }] });
    expect(await f.jobs([...keep(rows), { cells: { ...brief, id: "seed-order", enabled: false } }])).toMatchObject({ kind: "blocked", issues: [{ code: "duplicate-job" }] });
    expect(await f.jobs([...keep(rows), { cells: { ...brief, id: "weekly-digest" } }])).toMatchObject({ kind: "blocked", issues: [{ code: "duplicate-job" }] });
    expect(await f.jobs([...keep(rows), { cells: { ...brief, id: "harbor digest" } }])).toMatchObject({ kind: "blocked", issues: [{ code: "invalid-value" }] });
    expect(await f.jobs([...keep(rows), { cells: { ...brief, id: " harbor-digest" } }])).toMatchObject({ kind: "blocked", issues: [{ code: "invalid-value" }] });
    expect(await f.jobs([...keep(rows), { cells: { ...brief, id: "harbor-digest", expression: "0 7 * *" } }])).toMatchObject({ kind: "blocked", issues: [{ code: "invalid-schedule" }] });
    // The scheduler alone would accept host-dependent and offset spellings; the settings rule refuses them.
    for (const timezone of ["Mars/Olympus", "local", "UTC+1", "+01:00"]) {
      expect(await f.jobs([...keep(rows), { cells: { ...brief, id: "harbor-digest", timezone } }])).toMatchObject({ kind: "blocked", issues: [{ code: "invalid-schedule" }] });
    }
    expect(await f.jobs([...keep(rows), { cells: { ...brief, id: "harbor-digest", enabled: false, expression: "0 7 * *" } }])).toMatchObject({ kind: "blocked", issues: [{ code: "invalid-schedule" }] });
    expect(await f.jobs([...keep(rows), { cells: { ...brief, id: "harbor-digest", model: "openai-codex:not-a-model" } }])).toMatchObject({ kind: "blocked", issues: [{ code: "model-unavailable" }] });
    const added = await f.jobs([...keep(rows), { cells: { ...brief, id: "harbor-digest", model, effort: "high", maxRunMs: 600_000, notifyFailureCooldownHours: 2 } }]);
    expect(added).toMatchObject(ready);
    await f.save(added);
    expect((await f.file()).cron).toEqual({ jobs: [brief, { ...seed, enabled: false }, { ...brief, id: "harbor-digest", model, effort: "high", maxRunMs: 600_000, notifyFailureCooldownHours: 2 }] });
  });

  it("offers Off or an explicit listed destination; Inherited only while saved", async () => {
    const f = await fixture({ cron: { jobs: [{ ...brief, notify: true }, seed] } });
    const [inherited, plain] = await f.saved();
    expect(await f.jobs([{ handle: inherited!.handle, cells: { prompt: "Summarize Harbor for Atlas." } }, keep([plain!])[0]!])).toMatchObject(ready);
    expect(await f.jobs([keep([inherited!])[0]!, { handle: plain!.handle, cells: { notify: true } }])).toMatchObject({ kind: "blocked", issues: [{ code: "destination-unavailable" }] });
    expect(await f.jobs([keep([inherited!])[0]!, { handle: plain!.handle, cells: { notify: true, notifyConversationId: "telegram:-1009999999999" } }]))
      .toMatchObject({ kind: "blocked", issues: [{ code: "destination-unavailable" }] });
    expect(await f.jobs([...keep([inherited!, plain!]), { cells: { ...brief, id: "harbor-digest", notify: true } }])).toMatchObject({ kind: "blocked", issues: [{ code: "destination-unavailable" }] });
    const chosen = await f.jobs([{ handle: inherited!.handle, cells: { notifyConversationId: chat } }, { handle: plain!.handle, cells: { notify: true, notifyConversationId: "web:new" } }]);
    expect(chosen).toMatchObject({ ...ready, effects: [{ code: "notification-destination-changed", channel: "cron", count: 2, names: ["morning-brief", "seed-order"] }] });
    const off = await f.jobs([{ handle: inherited!.handle, cells: { notify: null } }, keep([plain!])[0]!]);
    expect(off).toMatchObject({ ...ready, effects: [{ code: "notification-destination-changed", names: ["morning-brief"], before: "Inherited", after: "Off" }] });
    expect(f.readNotifyDestinations).toHaveBeenCalled();
  });

  it("emits parameterized effects only for effective changes", async () => {
    const f = await fixture({ cron: { jobs: [brief, { ...seed, enabled: false }, { ...brief, id: "quiet-job", enabled: false }] } });
    const [a, b, c] = await f.saved();
    const plan = await f.jobs([{ handle: a!.handle, cells: { expression: "30 6 * * 1-5", model, effort: "high" } }, { handle: b!.handle, cells: { enabled: true } },
      { handle: c!.handle, cells: { expression: "5 5 * * *" } }]);
    expect(plan).toMatchObject({ ...ready, effects: [
      { code: "trigger-schedule-changed", channel: "cron", count: 1, names: ["morning-brief"],
        schedule: { beforeExpression: "0 7 * * 1-5", beforeTimezone: "Europe/Rome", afterExpression: "30 6 * * 1-5", afterTimezone: "Europe/Rome" } },
      { code: "interaction-starts-run", channel: "cron", count: 1, names: ["seed-order"] },
      { code: "preflight-armed", channel: "cron", count: 1, names: ["seed-order"] },
      { code: "trigger-route-changed", channel: "cron", count: 1, names: ["morning-brief"], before: "Default", after: `${model} · high` },
      { code: "trigger-volume-changed", channel: "cron", volume: { before: 1, after: 2 } },
    ] });
    expect(plan.effects).toHaveLength(5);
    expect(await f.jobs([...keep([a!, b!]), { handle: c!.handle, cells: { prompt: "Changed prompt" } }])).toMatchObject({ ...ready, effects: [] });
  });

  it("projects a pause from Automations, never clears it and reviews retained overrides", async () => {
    const f = await fixture({ cron: { jobs: [brief, seed] } });
    const store = await openCronControlStore(f.cwd);
    try {
      store.syncConfiguredJobs(["seed-order", "retired"]);
      for (const jobId of ["seed-order", "retired"]) {
        store.setEnabledAction({ jobId, enabled: false, idempotencyKey: `pause-${jobId}`, requestHash: cronActionRequestHash({ jobId, enabled: false }) });
      }
    } finally { await store.close(); }
    expect((await f.read()).cron?.control).toEqual({ state: "known", paused: ["seed-order"], resumed: [] });
    const [a, b] = await f.saved();
    // A paused job keeps its tick: enabling the paused ID's preflight does not arm it.
    const removed = await f.jobs([keep([a!])[0]!]);
    expect(removed).toMatchObject({ ...ready, effects: [{ code: "cron-override-retained", channel: "cron", names: ["seed-order"], override: "paused", removed: true }] });
    await f.save(removed);
    const { preflight: _command, ...authored } = seed;
    const restored = await f.jobs([...keep(await f.saved()), { cells: authored }]);
    expect(restored).toMatchObject({ ...ready, effects: [{ code: "cron-override-retained", names: ["seed-order"], override: "paused" }] });
    expect(restored.effects.map(({ code }) => code)).not.toContain("preflight-armed");
    await f.save(restored);
    const reused = await f.jobs([...keep(await f.saved()), { cells: { ...brief, id: "retired" } }]);
    expect(reused).toMatchObject({ ...ready, effects: [{ code: "cron-override-retained", names: ["retired"], override: "paused" }] });
    const inspection = await inspectCronControlStore(f.cwd);
    expect(inspection.status === "ready" ? Object.fromEntries(inspection.overrides) : inspection).toEqual({ "seed-order": false, retired: false });
    expect(b).toMatchObject({ cells: { enabled: true } });
  });

  it("binds the Automations state to the review: a pause set after Preview refuses Save", async () => {
    let overrides: Record<string, boolean> = {};
    const f = await fixture({ cron: { jobs: [brief] }, inspect: async () => known(overrides) });
    const plan = await f.jobs([...keep(await f.saved()), { cells: { ...brief, id: "harbor-digest" } }]);
    expect(plan).toMatchObject(ready);
    overrides = { "harbor-digest": false };
    await expect(f.save(plan)).rejects.toMatchObject({ code: "agent_settings_conflict" });
    const bytes = await readFile(f.configPath, "utf8");
    expect(JSON.parse(bytes).cron.jobs).toHaveLength(1);
    // A prompt edit has no effect to compare; the bound Automations state alone refuses Save.
    overrides = {};
    const quiet = await f.jobs([{ handle: (await f.saved())[0]!.handle, cells: { prompt: "Summarize Harbor for Atlas." } }]);
    expect(quiet).toMatchObject({ ...ready, effects: [] });
    overrides = { "morning-brief": false };
    await expect(f.save(quiet)).rejects.toMatchObject({ code: "agent_settings_conflict" });
    expect(await readFile(f.configPath, "utf8")).toBe(bytes);
  });

  it("treats unknown control state as no proof, and falls back to the configured value", async () => {
    const f = await fixture({ cron: { jobs: [{ ...seed, enabled: false }] }, inspect: async () => ({ status: "degraded", reason: "fictional" }) });
    const plan = await f.jobs([{ handle: (await f.saved())[0]!.handle, cells: { enabled: true } }]);
    expect(plan.effects.map(({ code }) => code)).toEqual(["interaction-starts-run", "preflight-armed", "trigger-volume-changed"]);
  });

  it("negotiates the group: un-negotiated callers cannot edit and get a generic Undo disclosure", async () => {
    const f = await fixture({ cron: { jobs: [brief] } });
    await expect(f.jobs([], ["telegram"])).rejects.toMatchObject({ code: "agent_settings_unsupported" });
    await expect(f.jobs([], [])).rejects.toMatchObject({ code: "agent_settings_unsupported" });
    const [row] = await f.saved();
    await f.save(await f.jobs([{ handle: row!.handle, cells: { expression: "30 6 * * 1-5" } }]));
    const legacy = await f.review({ kind: "undo" }, ["telegram", "slack"]);
    expect(legacy).toMatchObject({ ...ready, effects: [{ code: "other-config-restored" }], changes: [] });
    const negotiated = await f.review({ kind: "undo" });
    expect(negotiated).toMatchObject({ ...ready, effects: [{ code: "trigger-schedule-changed", channel: "cron" }], changes: [{ field: "cron.jobs" }] });
    await f.save(negotiated);
    expect((await f.file()).cron).toEqual({ jobs: [brief] });
    // A change with no effect still gets the generic disclosure for an older console.
    await f.save(await f.jobs([{ handle: (await f.saved())[0]!.handle, cells: { prompt: "Summarize Harbor for Atlas." } }]));
    expect(await f.review({ kind: "undo" }, ["telegram", "slack"])).toMatchObject({ ...ready, effects: [{ code: "other-config-restored" }], changes: [] });
    expect(await f.review({ kind: "undo" })).toMatchObject({ ...ready, effects: [], changes: [{ field: "cron.jobs" }] });
  });

  it("uses the same evaluator for offline restore, with the store read and never written", async () => {
    const cwd = trustedTestScratch(".worklab-b3b2a-"); roots.push(cwd);
    const inspect = vi.fn(async () => known({ "seed-order": false }));
    const inverse = await evaluateSettingsInverse({ runtime: { model }, context: { identityPath: "IDENTITY.md" }, cron: { jobs: [brief] } }, { runtime: { model }, context: { identityPath: "IDENTITY.md" }, cron: { jobs: [brief, seed] } },
      { cwd, configPath: join(cwd, "mono-agent.config.json"), env: { HOME: cwd }, durableEnvironment: { env: { HOME: cwd }, fingerprint: "fixture" }, inspectCronControl: inspect });
    expect(inverse).toMatchObject({ kind: "reviewed", issues: [], effects: [{ code: "cron-override-retained", channel: "cron", names: ["seed-order"], override: "paused" }] });
    expect(inspect).toHaveBeenCalledWith(cwd);
  });
});
afterEach(() => { expect(probes).toEqual([]); });
