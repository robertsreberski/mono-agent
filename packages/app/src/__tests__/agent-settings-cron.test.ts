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
import { cronActionRequestHash, inspectCronControlStore, openCronControlStore, type CronControlInspection } from "../cron/cron-control-store.js";
import { cronDestinationLabel, cronDestinations } from "../setup/settings-cron-policy.js";
import { expandedSettingsRegistry } from "../setup/agent-settings-v2-registry.js";
import { trustedTestScratch } from "./trusted-test-scratch.js";

// Effort admission, observable: a test may change the advertised capability after Preview.
const capability = vi.hoisted(() => ({ withdrawn: false, sol: undefined as readonly string[] | undefined }));
vi.mock("../providers/model-effort-capabilities.js", async (original) => {
  const actual = await original<typeof import("../providers/model-effort-capabilities.js")>();
  return { ...actual, resolveAdvertisedModelEffort: (...args: Parameters<typeof actual.resolveAdvertisedModelEffort>) =>
    capability.withdrawn ? { reasoning: true, reasoningMode: "effort", effortLevels: ["low"] } as ReturnType<typeof actual.resolveAdvertisedModelEffort>
      // A fictional pair where only Sol advertises some levels; every other model advertises low.
      : capability.sol !== undefined ? { reasoning: true, reasoningMode: "effort", effortLevels: JSON.stringify(args[0]).includes("sol") ? [...capability.sol] : ["low"] } as ReturnType<typeof actual.resolveAdvertisedModelEffort>
      : actual.resolveAdvertisedModelEffort(...args) };
});
// The count's loader check, observable: a test may change the folder after the projection read it.
const capture = vi.hoisted(() => ({ before: undefined as (() => Promise<void>) | undefined }));
vi.mock("../setup/config-candidate-validation.js", async (original) => {
  const actual = await original<typeof import("../setup/config-candidate-validation.js")>();
  return { ...actual, captureCandidateTriggerInputs: async (...args: Parameters<typeof actual.captureCandidateTriggerInputs>) => {
    const before = capture.before; capture.before = undefined;
    await before?.();
    return actual.captureCandidateTriggerInputs(...args);
  } };
});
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
  /** The saved environment the next start reads; the fixture's `env` is this process's own. */
  readonly durable?: "unreadable" | Record<string, string>;
  readonly config?: SettingsJson;
  /** A managed worker: trigger paths come from the durable environment. */
  readonly managed?: true;
}
async function fixture(options: Options = {}) {
  const cwd = trustedTestScratch(".worklab-b3b2a-"); roots.push(cwd);
  const configPath = join(cwd, "mono-agent.config.json");
  const config = { runtime: { model }, context: { identityPath: "IDENTITY.md" }, ...options.config, ...(options.cron === undefined ? {} : { cron: options.cron }) };
  await writeFile(configPath, `${JSON.stringify(config)}\n`, { mode: 0o600 });
  await writeFile(join(cwd, "IDENTITY.md"), "# Atlas\n", { mode: 0o600 });
  if (options.folder) {
    const dir = options.env?.MONO_AGENT_CRON_DIR ?? "cron";
    await mkdir(join(cwd, dir), { mode: 0o700 });
    for (const [name, text] of Object.entries(options.folder)) await writeFile(join(cwd, dir, name), text, { mode: 0o600 });
  }
  const loaded = resolveJsonMonoAgentConfig({ cwd, json: config as SettingsJson });
  const catalog = buildProviderModelCatalog({ configuredRoutes: configuredRuntimeModels(loaded.runtime), providers: resolveConfiguredProviders(loaded).entries });
  const env: Record<string, string> = { HOME: cwd, PATH: cwd, ...options.env };
  const destinations = options.destinations;
  const readNotifyDestinations = vi.fn(typeof destinations === "function" ? destinations : async () => destinations ?? [{ conversationId: chat, channelId: "telegram", fromAllowlist: true }]);
  const service = createAgentSettingsService({ cwd, configPath, env, loaded, catalog, provenance: async () => "Fixture", routeInputsKnown: true, readNotifyDestinations,
    ...(options.managed ? { managedTriggerInputs: true } : {}),
    ...(options.durable === "unreadable" ? { readDurableEnvironment: async () => { throw new Error("fictional unreadable dotenv"); } }
      : options.durable === undefined ? {} : { readDurableEnvironment: async () => ({ env: { HOME: cwd, PATH: cwd, ...options.durable as Record<string, string> }, fingerprint: "fixture-durable" }) }),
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
  return { cwd, configPath, env, service, read, review, jobs, saved, save, file, readNotifyDestinations };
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
    expect(snapshot.cron).toEqual({ list: "config", rows: [{ source: "folder", id: "weekly-digest", file: "cron/weekly-digest.md", expression: "0 9 * * 1", timezone: "UTC", enabled: true }],
      control: { state: "known", paused: ["seed-order"], resumed: ["weekly-digest"] },
      destinations: [{ value: chat, label: "Telegram · -1001234500011" }, { value: "web:new", label: "New web conversation" }],
      inherited: { value: chat, label: "Telegram · -1001234500011" } });
    expect(JSON.stringify(snapshot)).not.toMatch(/Private folder prompt|folder-check|Morgan/u);
    // Another read is never an older console's: the group is new in the claim.
    expect(f.service.v2.groups).toContain("cron");
  });

  it("reports a config list past the editor's row limit by count, and says when the rows are not the whole list", async () => {
    // 33 inline jobs load; the editor projects the list as oversized, with its count.
    const jobs = Array.from({ length: 33 }, (_, i) => ({ ...brief, id: `harbor-job-${i}` }));
    const f = await fixture({ cron: { jobs }, folder: { "weekly-digest.md": "---\nexpression: 0 9 * * 1\n---\nDigest" } });
    const snapshot = await f.read();
    expect(snapshot.fields.find(({ id }) => id === "cron.jobs")?.saved).toEqual({ state: "oversized", count: 33 });
    expect(snapshot.cron).toMatchObject({ list: "config", rows: [{ source: "folder", id: "weekly-digest" }] });
    expect(snapshot.cron?.partial).toBeUndefined();
    // An environment list the agent's loader cannot read: its jobs are not rows, so a count from the rows is not verifiable.
    const unread = await fixture({ cron: { jobs: [brief] }, env: { MONO_AGENT_CRON_JOBS_JSON: "[{" } });
    expect((await unread.read()).cron).toMatchObject({ list: "environment", rows: [], partial: true });
    // A job the loader accepts but the console does not project (an ID past its display bound): not a row, so not countable from rows.
    const padded = JSON.stringify([{ id: "harbor-".repeat(40), expression: "15 2 * * *", prompt: "Back up Atlas." }, { id: "harbor-sweep", expression: "45 3 * * *", prompt: "Sweep." }]);
    const hidden = await fixture({ cron: { jobs: [brief] }, env: { MONO_AGENT_CRON_JOBS_JSON: padded } });
    expect((await hidden.read()).cron).toMatchObject({ list: "environment", rows: [{ id: "harbor-sweep" }], partial: true });
    // A job every loader accepts but the console does not project (an ID with an invisible format character): rows are not the whole list.
    const invisible = JSON.stringify([{ id: "backup\u200bcheck", expression: "15 2 * * *", prompt: "Back up Atlas." }, { id: "harbor-sweep", expression: "45 3 * * *", prompt: "Sweep." }]);
    const unshown = await fixture({ cron: { jobs: [brief] }, env: { MONO_AGENT_CRON_JOBS_JSON: invisible } });
    expect((await unshown.read()).cron).toMatchObject({ list: "environment", rows: [{ id: "harbor-sweep" }], partial: true });
    // A list only this shell uses, which its loader cannot read: the run-only figure is not verifiable either.
    const shell = await fixture({ cron: { jobs: [brief] }, env: { MONO_AGENT_CRON_JOBS_JSON: "[{" }, durable: {} });
    expect((await shell.read()).cron).toMatchObject({ list: "config", partial: true });
  });

  it("counts jobs only when each start's own loader accepts exactly the jobs it lists", async () => {
    // An unreadable saved environment never falls back to this process's values for the count.
    const unreadable = await fixture({ cron: { jobs: [brief] }, env: { MONO_AGENT_CRON_JOBS_JSON: "[]" }, durable: "unreadable" });
    expect((await unreadable.read()).cron).toMatchObject({ partial: true });
    // An inline row the adapter rejects (no prompt) is shown but not counted.
    const promptless = await fixture({ cron: { jobs: [brief, { id: "seed-check", expression: "0 8 * * *" }] } });
    expect((await promptless.read()).cron).toMatchObject({ partial: true });
    // An ID shared by an inline and a folder job: the combined loader rejects the list.
    const duplicate = await fixture({ cron: { jobs: [brief] }, folder: { "morning-brief.md": "---\nexpression: 0 9 * * 1\n---\nDigest" } });
    expect((await duplicate.read()).cron).toMatchObject({ partial: true });
    // Both starts accepted, as listed: countable.
    const fine = await fixture({ cron: { jobs: [brief] }, env: { MONO_AGENT_CRON_DIR: "shell-jobs" }, durable: {},
      folder: { "weekly-digest.md": "---\nexpression: 0 9 * * 1\n---\nDigest" } });
    await mkdir(join(fine.cwd, "cron"), { mode: 0o700 });
    expect((await fine.read()).cron).not.toHaveProperty("partial");
    expect((await fine.read()).cron).not.toHaveProperty("runOnlyPartial");
    // A folder job added after the projection read the folder, before the loader check: not counted.
    const digest = "---\nexpression: 0 9 * * 1\n---\nDigest";
    const moving = await fixture({ cron: { jobs: [brief] }, folder: { "weekly-digest.md": digest } });
    expect((await moving.read()).cron).not.toHaveProperty("partial");
    capture.before = () => writeFile(join(moving.cwd, "cron", "harbor-sweep.md"), digest, { mode: 0o600 });
    const raced = (await moving.read()).cron;
    expect(capture.before).toBeUndefined();
    expect(raced).toMatchObject({ rows: [{ id: "weekly-digest" }], partial: true });
    expect(raced?.rows).toHaveLength(1);
    expect((await moving.read()).cron).toMatchObject({ rows: [{ id: "harbor-sweep" }, { id: "weekly-digest" }] });
    expect((await moving.read()).cron).not.toHaveProperty("partial");
    // Only one job's prompt changed between the two reads, at the same count: not counted.
    const edited = await fixture({ cron: { jobs: [brief] }, folder: { "weekly-digest.md": digest } });
    capture.before = () => writeFile(join(edited.cwd, "cron", "weekly-digest.md"), "---\nexpression: 0 9 * * 1\n---\nDigest, revised", { mode: 0o600 });
    expect((await edited.read()).cron).toMatchObject({ rows: [{ id: "weekly-digest" }], partial: true });
    expect(capture.before).toBeUndefined();
    expect((await edited.read()).cron).not.toHaveProperty("partial");
    // The same two jobs, in the other order: not counted.
    const first = "---\nid: harbor-sweep\nexpression: 45 3 * * *\n---\nSweep", second = "---\nid: weekly-digest\nexpression: 0 9 * * 1\n---\nDigest";
    const swapped = await fixture({ cron: { jobs: [brief] }, folder: { "a-job.md": first, "b-job.md": second } });
    capture.before = async () => {
      await writeFile(join(swapped.cwd, "cron", "a-job.md"), second, { mode: 0o600 });
      await writeFile(join(swapped.cwd, "cron", "b-job.md"), first, { mode: 0o600 });
    };
    expect((await swapped.read()).cron).toMatchObject({ rows: [{ id: "harbor-sweep" }, { id: "weekly-digest" }], partial: true });
    expect(capture.before).toBeUndefined();
    expect((await swapped.read()).cron).toMatchObject({ rows: [{ id: "weekly-digest" }, { id: "harbor-sweep" }] });
    expect((await swapped.read()).cron).not.toHaveProperty("partial");
  });

  it("treats one folder as one folder however each start spells it", async () => {
    // The saved path has spaces around it; this shell names the same folder plainly. The loader reads one folder for both starts.
    const spaced = await fixture({ cron: { jobs: [brief], dir: " cron " }, env: { MONO_AGENT_CRON_DIR: "cron" }, durable: {},
      folder: { "weekly-digest.md": "---\nexpression: 0 9 * * 1\n---\nDigest" } });
    const cron = (await spaced.read()).cron;
    expect(cron?.rows).toEqual([{ source: "folder", id: "weekly-digest", file: "cron/weekly-digest.md", expression: "0 9 * * 1", timezone: "UTC", enabled: true }]);
    expect(cron).not.toHaveProperty("runOnly");
    expect(cron).not.toHaveProperty("partial");
    expect(cron).not.toHaveProperty("runOnlyPartial");
  });

  it("gives no run-only figure when this shell loads a list it does not show as run-only", async () => {
    // The managed start uses its saved environment list; a blank override in this shell falls
    // through to the saved config list, and its own folder adds a job. Only the folder job is run-only.
    const blank = await fixture({ cron: { jobs: [brief] }, env: { MONO_AGENT_CRON_JOBS_JSON: "", MONO_AGENT_CRON_DIR: "shell-jobs" },
      durable: { MONO_AGENT_CRON_JOBS_JSON: JSON.stringify([{ id: "harbor-sweep", expression: "45 3 * * *", prompt: "Sweep." }]) },
      folder: { "weekly-digest.md": "---\nexpression: 0 9 * * 1\n---\nDigest" } });
    await mkdir(join(blank.cwd, "cron"), { mode: 0o700 });
    const cron = (await blank.read()).cron;
    expect(cron).toMatchObject({ list: "environment", runOnly: ["folder"], runOnlyPartial: true, rows: [{ id: "harbor-sweep" }, { id: "weekly-digest", runOnly: true }] });
    expect(cron).not.toHaveProperty("partial");
    // Without a config list the blank override loads no list at all: nothing is left out of the figure.
    const none = await fixture({ env: { MONO_AGENT_CRON_JOBS_JSON: "" }, durable: { MONO_AGENT_CRON_JOBS_JSON: JSON.stringify([{ id: "harbor-sweep", expression: "45 3 * * *", prompt: "Sweep." }]) } });
    expect((await none.read()).cron).toMatchObject({ list: "environment", rows: [{ id: "harbor-sweep" }] });
    expect((await none.read()).cron).not.toHaveProperty("runOnlyPartial");
    // This shell's own list is shown as run-only: the figure stands.
    const own = await fixture({ cron: { jobs: [brief] }, env: { MONO_AGENT_CRON_JOBS_JSON: JSON.stringify([{ id: "harbor-sweep", expression: "45 3 * * *", prompt: "Sweep." }]) }, durable: {} });
    expect((await own.read()).cron).toMatchObject({ list: "config", runOnly: ["list"], rows: [{ id: "harbor-sweep", runOnly: true }] });
    expect((await own.read()).cron).not.toHaveProperty("runOnlyPartial");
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
    expect(chosen).toMatchObject({ ...ready, effects: [{ code: "notification-destination-changed", channel: "cron", count: 2, targets: [
      { name: "morning-brief", before: { kind: "inherited" }, after: { kind: "chosen", label: "Telegram · -1001234500011" } },
      { name: "seed-order", before: { kind: "off" }, after: { kind: "chosen", label: "New web conversation" } }] }] });
    const off = await f.jobs([{ handle: inherited!.handle, cells: { notify: null } }, keep([plain!])[0]!]);
    expect(off).toMatchObject({ ...ready, effects: [{ code: "notification-destination-changed", count: 1, targets: [{ name: "morning-brief", before: { kind: "inherited" }, after: { kind: "off" } }] }] });
    expect(f.readNotifyDestinations).toHaveBeenCalled();
  });

  it("emits parameterized effects only for effective changes", async () => {
    const f = await fixture({ cron: { jobs: [brief, { ...seed, enabled: false }, { ...brief, id: "quiet-job", enabled: false }] } });
    const [a, b, c] = await f.saved();
    const plan = await f.jobs([{ handle: a!.handle, cells: { expression: "30 6 * * 1-5", model, effort: "high" } }, { handle: b!.handle, cells: { enabled: true } },
      { handle: c!.handle, cells: { expression: "5 5 * * *" } }]);
    expect(plan).toMatchObject({ ...ready, effects: [
      { code: "trigger-schedule-changed", channel: "cron", count: 1,
        schedules: [{ name: "morning-brief", before: { expression: "0 7 * * 1-5", timezone: "Europe/Rome" }, after: { expression: "30 6 * * 1-5", timezone: "Europe/Rome" } }] },
      { code: "interaction-starts-run", channel: "cron", count: 1, names: ["seed-order"] },
      { code: "preflight-armed", channel: "cron", count: 1, names: ["seed-order"] },
      { code: "trigger-route-changed", channel: "cron", count: 1, routes: [{ name: "morning-brief", before: {}, after: { model, effort: "high" } }] },
      { code: "trigger-volume-changed", channel: "cron", volume: { before: 1, after: 2 } },
    ] });
    expect(plan.effects).toHaveLength(5);
    expect(plan.effects.some((effect) => effect.pauseUnknown)).toBe(false);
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
    await expect(f.save(plan)).rejects.toMatchObject({ code: "agent_settings_automations_changed", message: expect.stringContaining("Automations changed this job's pause after Review.") });
    const bytes = await readFile(f.configPath, "utf8");
    expect(JSON.parse(bytes).cron.jobs).toHaveLength(1);
    // A prompt edit has no effect to compare; the bound Automations state alone refuses Save.
    overrides = {};
    const quiet = await f.jobs([{ handle: (await f.saved())[0]!.handle, cells: { prompt: "Summarize Harbor for Atlas." } }]);
    expect(quiet).toMatchObject({ ...ready, effects: [] });
    overrides = { "morning-brief": false };
    await expect(f.save(quiet)).rejects.toMatchObject({ code: "agent_settings_automations_changed" });
    expect(await readFile(f.configPath, "utf8")).toBe(bytes);
    // Review again sees the current state and saves.
    const again = await f.jobs([{ handle: (await f.saved())[0]!.handle, cells: { prompt: "Summarize Harbor for Atlas." } }]);
    expect(again).toMatchObject(ready);
    await f.save(again);
    expect((await f.file()).cron).toEqual({ jobs: [{ ...brief, prompt: "Summarize Harbor for Atlas." }] });
  });

  it("rechecks Automations at every Save attestation and immediately before publication", async () => {
    // The pause appears only at one point of Save: the second attestation or
    // the final check under the settings lock, never at Preview.
    let phase: "preview" | "attest-2" | "publish" | undefined, calls = 0;
    const inspect = async (): Promise<CronControlInspection> => {
      const publishing = (new Error().stack ?? "").includes("verifyBeforePublish");
      if (phase !== undefined && phase !== "preview") calls += publishing ? 0 : 1;
      const paused = phase === "publish" ? publishing : phase === "attest-2" ? !publishing && calls === 2 : false;
      return known(paused ? { "morning-brief": false } : {});
    };
    for (const target of ["attest-2", "publish"] as const) {
      const f = await fixture({ cron: { jobs: [brief] }, inspect });
      phase = "preview"; calls = 0;
      const plan = await f.jobs([{ handle: (await f.saved())[0]!.handle, cells: { expression: "30 6 * * 1-5" } }]);
      expect(plan).toMatchObject(ready);
      const bytes = await readFile(f.configPath, "utf8");
      phase = target;
      await expect(f.save(plan)).rejects.toMatchObject({ code: "agent_settings_automations_changed" });
      expect(await readFile(f.configPath, "utf8")).toBe(bytes);
      phase = undefined;
      await f.save(await f.jobs([{ handle: (await f.saved())[0]!.handle, cells: { expression: "30 6 * * 1-5" } }]));
      expect((await f.file()).cron).toEqual({ jobs: [{ ...brief, expression: "30 6 * * 1-5" }] });
    }
  });

  it("never overwrites a terminal edit made during the last Automations check, for Save and Undo", async () => {
    let edit: string | undefined;
    const f = await fixture({ cron: { jobs: [brief] }, inspect: async () => {
      if (edit !== undefined && (new Error().stack ?? "").includes("verifyBeforePublish")) await writeFile(f.configPath, edit);
      return known({});
    } });
    const plan = await f.jobs([{ handle: (await f.saved())[0]!.handle, cells: { expression: "30 6 * * 1-5" } }]);
    edit = `${JSON.stringify({ runtime: { model }, context: { identityPath: "IDENTITY.md" }, cron: { jobs: [brief] }, agent: { name: "Atlas" } })}\n`;
    await expect(f.save(plan)).rejects.toMatchObject({ code: "agent_settings_conflict" });
    expect(await readFile(f.configPath, "utf8")).toBe(edit);
    // Undo: a saved change, then a terminal edit during Undo's last check.
    edit = undefined;
    await f.save(await f.jobs([{ handle: (await f.saved())[0]!.handle, cells: { expression: "30 6 * * 1-5" } }]));
    const undo = await f.review({ kind: "undo" });
    expect(undo).toMatchObject(ready);
    edit = `${JSON.stringify({ ...(await f.file()), agent: { name: "Atlas" } })}\n`;
    await expect(f.save(undo)).rejects.toMatchObject({ code: "agent_settings_conflict" });
    expect(await readFile(f.configPath, "utf8")).toBe(edit);
  });

  it("binds folder readability to the review", async () => {
    const f = await fixture({ cron: { jobs: [brief] }, folder: { "weekly-digest.md": "---\nexpression: 0 9 * * 1\n---\nDigest" } });
    const plan = await f.jobs([{ handle: (await f.saved())[0]!.handle, cells: { prompt: "Summarize Harbor for Atlas." } }]);
    expect(plan).toMatchObject({ ...ready, effects: [] });
    // A group-writable member makes the folder unreadable to the verified reader.
    await writeFile(join(f.cwd, "cron", "tool-check.md"), "---\nexpression: 0 8 * * *\n---\nCheck", { mode: 0o620 });
    await chmod(join(f.cwd, "cron", "tool-check.md"), 0o620);
    await expect(f.save(plan)).rejects.toMatchObject({ code: "agent_settings_conflict" });
  });

  it("names an Automations change only to a console that reviewed Scheduled jobs", async () => {
    let overrides: Record<string, boolean> = {};
    const f = await fixture({ cron: { jobs: [brief] }, inspect: async () => known(overrides) });
    await f.save(await f.jobs([{ handle: (await f.saved())[0]!.handle, cells: { expression: "30 6 * * 1-5" } }]));
    const legacy = await f.review({ kind: "undo" }, ["telegram", "slack"]);
    expect(legacy).toMatchObject({ ...ready, effects: [{ code: "other-config-restored" }] });
    overrides = { "morning-brief": false };
    await expect(f.save(legacy)).rejects.toMatchObject({ code: "agent_settings_conflict" });
  });

  it("compares the Automations state twice at Preview", async () => {
    let calls = 0, counting = false;
    const f = await fixture({ cron: { jobs: [brief] }, inspect: async () => known(counting && ++calls === 2 ? { "morning-brief": false } : {}) });
    const { version, process, revision } = await f.read();
    const [row] = await f.saved();
    counting = true;
    await expect(f.service.v2.preview({ version, process, revision, groups: GROUPS,
      intent: { kind: "edit", basic: [], edits: [{ kind: "rows", field: "cron.jobs", rows: [{ handle: row!.handle, cells: { expression: "30 6 * * 1-5" } }] }] } }))
      .rejects.toMatchObject({ code: "agent_settings_conflict" });
  });

  it("checks destinations again at Save", async () => {
    let listed = true;
    const f = await fixture({ cron: { jobs: [seed] }, destinations: async () => listed ? [{ conversationId: chat, channelId: "telegram" }] : [] });
    const plan = await f.jobs([{ handle: (await f.saved())[0]!.handle, cells: { notify: true, notifyConversationId: chat } }]);
    expect(plan).toMatchObject(ready);
    listed = false;
    await expect(f.save(plan)).rejects.toMatchObject({ code: "agent_settings_conflict" });
    expect((await f.file()).cron).toEqual({ jobs: [seed] });
  });

  it("treats unknown control state as no proof: configured counts and possible checks, each qualified", async () => {
    for (const inspect of [async (): Promise<CronControlInspection> => ({ status: "degraded", reason: "fictional" }), async (): Promise<CronControlInspection> => { throw new Error("fictional store failure"); }]) {
      const f = await fixture({ cron: { jobs: [{ ...seed, enabled: false }, brief] }, inspect });
      const [a, b] = await f.saved();
      const plan = await f.jobs([{ handle: a!.handle, cells: { enabled: true } }, keep([b!])[0]!]);
      expect(plan).toMatchObject({ ...ready, effects: [
        { code: "interaction-starts-run", channel: "cron", names: ["seed-order"], pauseUnknown: true },
        { code: "preflight-armed", channel: "cron", names: ["seed-order"], pauseUnknown: true },
        { code: "trigger-volume-changed", channel: "cron", volume: { before: 1, after: 2 }, pauseUnknown: true },
      ] });
      expect(JSON.stringify(plan)).not.toContain("fictional");
      // Schedules, destinations and models are configured changes too.
      const changed = await f.jobs([keep([a!])[0]!, { handle: b!.handle, cells: { expression: "30 6 * * 1-5", notify: true, notifyConversationId: chat, model } }]);
      expect(changed).toMatchObject({ ...ready, effects: [
        { code: "trigger-schedule-changed", channel: "cron", count: 1, pauseUnknown: true },
        { code: "notification-destination-changed", channel: "cron", count: 1, pauseUnknown: true },
        { code: "trigger-route-changed", channel: "cron", count: 1, pauseUnknown: true },
      ] });
    }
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

  it("reads shell-only sources as real sources: a folder binding set only in this process refuses a colliding ID", async () => {
    const f = await fixture({ cron: { jobs: [brief] }, env: { MONO_AGENT_CRON_DIR: "shell-jobs" }, durable: {},
      folder: { "weekly-digest.md": "---\nexpression: 0 9 * * 1\n---\nDigest" } });
    await mkdir(join(f.cwd, "cron"), { mode: 0o700 });
    const snapshot = await f.read();
    expect(snapshot.cron).toMatchObject({ list: "config", runOnly: ["folder"], rows: [{ source: "folder", id: "weekly-digest", file: "shell-jobs/weekly-digest.md", runOnly: true }] });
    expect(await f.jobs([...keep(await f.saved()), { cells: { ...brief, id: "weekly-digest" } }]))
      .toMatchObject({ kind: "blocked", issues: [{ code: "cron-start-rejected", field: "cron.jobs", start: "shell", reason: "duplicate-job" }] });
    expect(await f.jobs([...keep(await f.saved()), { cells: { ...brief, id: "harbor-digest" } }])).toMatchObject(ready);
  });

  it("validates the candidate with the adapter loader over shell-only sources too", async () => {
    const f = await fixture({ cron: { jobs: [brief] }, env: { MONO_AGENT_CRON_DIR: "shell-jobs" }, durable: {},
      folder: { "weekly-digest.md": "---\nexpression: 0 9 * *\n---\nDigest" } });
    await mkdir(join(f.cwd, "cron"), { mode: 0o700 });
    // The policy cannot read this folder's jobs; the agent's own loader, given the shell's binding, refuses the candidate.
    expect(await f.jobs([{ handle: (await f.saved())[0]!.handle, cells: { expression: "30 6 * * 1-5" } }]))
      .toMatchObject({ kind: "blocked", issues: [{ code: "cron-start-rejected", start: "shell", reason: "invalid" }] });
  });

  it("refuses removing the last row when it would reveal older single-job fields set only in this process", async () => {
    const f = await fixture({ cron: { jobs: [brief] }, env: { MONO_AGENT_CRON_EXPRESSION: "0 7 * * *", MONO_AGENT_CRON_PROMPT: "Legacy Harbor brief." }, durable: {} });
    expect((await f.read()).cron).toMatchObject({ list: "config" });
    expect(await f.jobs([])).toMatchObject({ kind: "blocked", issues: [{ code: "cron-legacy-revealed", field: "cron.jobs" }] });
  });

  it("keeps the config list in force when only this shell has an environment list, marked This run only", async () => {
    // The next managed start loads the config rows; only a start from this shell replaces them.
    const listed = JSON.stringify([{ id: "harbor-sweep", expression: "45 3 * * *", prompt: "Sweep the Harbor logs." }]);
    const f = await fixture({ cron: { jobs: [brief] }, env: { MONO_AGENT_CRON_JOBS_JSON: listed }, durable: {} });
    const snapshot = await f.read();
    expect(snapshot.cron).toMatchObject({ list: "config", runOnly: ["list"], rows: [{ source: "environment", id: "harbor-sweep", runOnly: true }] });
    const field = snapshot.fields.find(({ id }) => id === "cron.jobs")!;
    expect(field.unavailable).toBeUndefined();
    expect(field.saved).toMatchObject({ state: "value", value: [{ cells: { id: "morning-brief" } }] });
    // Its config rows stay editable, checked under both starts.
    expect(await f.jobs([{ handle: (await f.saved())[0]!.handle, cells: { expression: "30 6 * * 1-5" } }])).toMatchObject(ready);
    expect(await f.jobs([...keep(await f.saved()), { cells: { ...brief, id: "harbor-sweep" } }])).toMatchObject(ready);
    // An empty list only this shell sets is marked too.
    const empty = await fixture({ cron: { jobs: [brief] }, env: { MONO_AGENT_CRON_JOBS_JSON: "[]" }, durable: { MONO_AGENT_CRON_DIR: "cron" } });
    expect((await empty.read()).cron).toMatchObject({ list: "config", rows: [], runOnly: ["list"] });
    // The managed start's own environment list still locks the config list, and is not run-only.
    const saved = await fixture({ cron: { jobs: [brief] }, env: { MONO_AGENT_CRON_JOBS_JSON: "[]" }, durable: { MONO_AGENT_CRON_JOBS_JSON: "[]" } });
    expect((await saved.read()).cron?.runOnly).toBeUndefined();
    expect((await saved.read()).fields.find(({ id }) => id === "cron.jobs")).toMatchObject({ environment: "MONO_AGENT_CRON_JOBS_JSON", unavailable: { code: "environment" } });
    expect(await saved.jobs([{ handle: (await saved.saved())[0]!.handle, cells: { expression: "30 6 * * 1-5" } }])).toMatchObject({ kind: "blocked", issues: [{ code: "environment" }] });
  });

  it("checks the next start from this shell too when its Cron values differ from the saved ones", async () => {
    // The dotenv binds one folder; the shell that started this process binds another.
    const f = await fixture({ cron: { jobs: [brief] }, env: { MONO_AGENT_CRON_DIR: "shell-jobs" }, durable: { MONO_AGENT_CRON_DIR: "cron" },
      folder: { "weekly-digest.md": "---\nexpression: 0 9 * * 1\n---\nDigest" } });
    await mkdir(join(f.cwd, "cron"), { mode: 0o700 });
    // Read shows each start's folder; this shell's own is This run only.
    expect((await f.read()).cron).toMatchObject({ list: "config", runOnly: ["folder"],
      rows: [{ source: "folder", id: "weekly-digest", file: "shell-jobs/weekly-digest.md", runOnly: true }] });
    expect(await f.jobs([...keep(await f.saved()), { cells: { ...brief, id: "weekly-digest" } }]))
      .toMatchObject({ kind: "blocked", issues: [{ code: "cron-start-rejected", field: "cron.jobs", start: "shell", reason: "duplicate-job" }] });
    expect(await f.jobs([...keep(await f.saved()), { cells: { ...brief, id: "harbor-digest" } }])).toMatchObject(ready);
  });

  it("refuses an edit the next start from this shell would reject: 63 folder jobs there, none in the saved folder", async () => {
    const f = await fixture({ cron: { jobs: [brief] }, env: { MONO_AGENT_CRON_DIR: "shell-jobs" }, durable: { MONO_AGENT_CRON_DIR: "cron" } });
    await mkdir(join(f.cwd, "cron"), { mode: 0o700 });
    await mkdir(join(f.cwd, "shell-jobs"), { mode: 0o700 });
    for (let i = 1; i <= 63; i++) await writeFile(join(f.cwd, "shell-jobs", `digest-${String(i).padStart(2, "0")}.md`), `---\nexpression: 0 9 * * 1\n---\nDigest ${i}`, { mode: 0o600 });
    const snapshot = await f.read();
    expect(snapshot.cron).toMatchObject({ list: "config", runOnly: ["folder"] });
    expect(snapshot.cron?.rows).toHaveLength(63);
    expect(snapshot.cron?.rows.every((row) => row.runOnly === true && row.file?.startsWith("shell-jobs/"))).toBe(true);
    const plan = await f.jobs([...keep(await f.saved()), { cells: { ...brief, id: "harbor-digest" } }]);
    expect(plan).toMatchObject({ kind: "blocked", issues: [{ code: "cron-start-rejected", field: "cron.jobs", start: "shell", reason: "too-many-jobs" }] });
    // Editing within the limit is fine for both starts.
    expect(await f.jobs([{ handle: (await f.saved())[0]!.handle, cells: { expression: "30 6 * * 1-5" } }])).toMatchObject(ready);
  });

  it("validates the next managed start against the durable environment, never what the worker inherited", async () => {
    // The worker kept a folder binding the owner has since removed from the dotenv.
    const f = await fixture({ managed: true, cron: { jobs: [brief] }, env: { MONO_AGENT_CRON_DIR: "former-folder" }, durable: {},
      folder: { "harbor-digest.md": "---\nexpression: 0 9 * * 1\n---\nDigest" } });
    await mkdir(join(f.cwd, "cron"), { mode: 0o700 });
    await writeFile(join(f.cwd, "cron", "weekly-digest.md"), "---\nexpression: 0 9 * * 1\n---\nDigest", { mode: 0o600 });
    // Read: the managed start's folder unmarked, the inherited one This run only.
    expect((await f.read()).cron).toMatchObject({ list: "config", runOnly: ["folder"], rows: [
      { source: "folder", id: "weekly-digest", file: "cron/weekly-digest.md" },
      { source: "folder", id: "harbor-digest", file: "former-folder/harbor-digest.md", runOnly: true }] });
    expect((await f.read()).cron?.rows[0]?.runOnly).toBeUndefined();
    // An inline ID that collides with the default folder the next managed start reads.
    expect(await f.jobs([...keep(await f.saved()), { cells: { ...brief, id: "weekly-digest" } }]))
      .toMatchObject({ kind: "blocked", issues: [{ code: "cron-start-rejected", field: "cron.jobs", start: "managed", reason: "duplicate-job" }] });
    expect(await f.jobs([...keep(await f.saved()), { cells: { ...brief, id: "seed-check" } }])).toMatchObject(ready);
    // A job file only the next managed start loads, which its loader rejects: full validation runs under that start's own binding.
    await writeFile(join(f.cwd, "cron", "tool-check.md"), "---\nexpression: 0 9 * *\n---\nCheck", { mode: 0o600 });
    expect(await f.jobs([{ handle: (await f.saved())[0]!.handle, cells: { expression: "30 6 * * 1-5" } }]))
      .toMatchObject({ kind: "blocked", issues: [{ code: "cron-start-rejected", field: "cron.jobs", start: "managed", reason: "invalid" }] });
  });

  it("names the start whose full validation fails, in both directions", async () => {
    // Only the managed start's folder holds a job its loader rejects.
    const f = await fixture({ cron: { jobs: [brief] }, env: { MONO_AGENT_CRON_DIR: "shell-jobs" }, durable: { MONO_AGENT_CRON_DIR: "cron" },
      folder: { "weekly-digest.md": "---\nexpression: 0 9 * * 1\n---\nDigest" } });
    await mkdir(join(f.cwd, "cron"), { mode: 0o700 });
    await writeFile(join(f.cwd, "cron", "tool-check.md"), "---\nexpression: 0 9 * *\n---\nCheck", { mode: 0o600 });
    expect(await f.jobs([{ handle: (await f.saved())[0]!.handle, cells: { expression: "30 6 * * 1-5" } }]))
      .toMatchObject({ kind: "blocked", issues: [{ code: "cron-start-rejected", field: "cron.jobs", start: "managed", reason: "invalid" }] });
  });

  it("shows both starts' environment lists when their contents differ", async () => {
    const list = (id: string) => JSON.stringify([{ id, expression: "15 2 * * *", prompt: "Back up Atlas." }]);
    const f = await fixture({ cron: { jobs: [brief] }, env: { MONO_AGENT_CRON_JOBS_JSON: list("harbor-sweep") }, durable: { MONO_AGENT_CRON_JOBS_JSON: list("backup-check") } });
    expect((await f.read()).cron).toMatchObject({ list: "environment", runOnly: ["list"], rows: [
      { source: "environment", id: "backup-check" }, { source: "environment", id: "harbor-sweep", runOnly: true }] });
    expect((await f.read()).cron?.rows[0]?.runOnly).toBeUndefined();
  });

  it("binds this shell's folder into the review, and checks it again before publication", async () => {
    let edit = false;
    const f = await fixture({ cron: { jobs: [brief] }, env: { MONO_AGENT_CRON_DIR: "shell-jobs" }, durable: { MONO_AGENT_CRON_DIR: "cron" },
      folder: { "weekly-digest.md": "---\nexpression: 0 9 * * 1\n---\nDigest" }, inspect: async () => {
        if (edit && (new Error().stack ?? "").includes("verifyBeforePublish")) {
          edit = false;
          await writeFile(join(f.cwd, "shell-jobs", "late-check.md"), "---\nexpression: 0 8 * * *\n---\nCheck", { mode: 0o600 });
        }
        return known({});
      } });
    await mkdir(join(f.cwd, "cron"), { mode: 0o700 });
    const change = async () => f.jobs([{ handle: (await f.saved())[0]!.handle, cells: { expression: "30 6 * * 1-5" } }]);
    // A job added to this shell's folder after Preview.
    const plan = await change();
    expect(plan).toMatchObject(ready);
    await writeFile(join(f.cwd, "shell-jobs", "tool-check.md"), "---\nexpression: 0 8 * * *\n---\nCheck", { mode: 0o600 });
    await expect(f.save(plan)).rejects.toMatchObject({ code: "agent_settings_conflict" });
    // A job added there during publication.
    const again = await change();
    expect(again).toMatchObject(ready);
    edit = true;
    await expect(f.save(again)).rejects.toMatchObject({ code: "agent_settings_conflict" });
    expect((await f.file()).cron).toEqual({ jobs: [brief] });
  });

  it("names the start whose folder fails its trust check, only to a console that reviewed Scheduled jobs", async () => {
    // This shell's folder is trusted; the next managed start's is world-writable,
    // which every platform refuses (a group-writable folder is trusted on Linux
    // when the group is the owner's private group).
    const f = await fixture({ cron: { jobs: [brief] }, env: { MONO_AGENT_CRON_DIR: "shell-jobs" }, durable: {},
      folder: { "weekly-digest.md": "---\nexpression: 0 9 * * 1\n---\nDigest" } });
    await mkdir(join(f.cwd, "cron"), { mode: 0o700 });
    await chmod(join(f.cwd, "cron"), 0o777);
    const edit = async () => f.jobs([{ handle: (await f.saved())[0]!.handle, cells: { expression: "30 6 * * 1-5" } }]);
    expect((await edit()).issues).toEqual([{ code: "unsafe-path", field: "cron.jobs", start: "managed" }]);
    // A drafted primary model validates both starts too; an older console sees the plain refusal.
    const primary = { kind: "edit" as const, basic: [{ kind: "set" as const, field: "runtime.model" as const, value: "openai-codex:gpt-6.1-sol" }], edits: [] };
    expect((await f.review(primary)).issues).toEqual([{ code: "unsafe-path", field: "cron.jobs", start: "managed" }]);
    expect((await f.review(primary, ["telegram", "slack"])).issues).toEqual([{ code: "unsafe-path" }]);
  });

  it("binds this shell's raw Cron inputs into the review, not only the folder they resolve to", async () => {
    const f = await fixture({ cron: { jobs: [brief] }, env: { MONO_AGENT_CRON_DIR: "shell-jobs" }, durable: { MONO_AGENT_CRON_DIR: "cron" },
      folder: { "weekly-digest.md": "---\nexpression: 0 9 * * 1\n---\nDigest" } });
    await mkdir(join(f.cwd, "cron"), { mode: 0o700 });
    const change = async () => f.jobs([{ handle: (await f.saved())[0]!.handle, cells: { expression: "30 6 * * 1-5" } }]);
    const plan = await change();
    expect(plan).toMatchObject(ready);
    // The same folder, spelled differently in this process after Review.
    f.env.MONO_AGENT_CRON_DIR = "./shell-jobs";
    await expect(f.save(plan)).rejects.toMatchObject({ code: "agent_settings_conflict" });
    expect((await f.file()).cron).toEqual({ jobs: [brief] });
    await expect(f.save(await change())).resolves.toMatchObject({ kind: "saved" });
  });

  it("names a shell start's rejection only to a console that reviewed Scheduled jobs", async () => {
    const f = await fixture({ cron: { jobs: [brief] }, env: { MONO_AGENT_CRON_DIR: "shell-jobs" }, durable: { MONO_AGENT_CRON_DIR: "cron" },
      folder: { "weekly-digest.md": "---\nexpression: 0 9 * * 1\n---\nDigest" } });
    await mkdir(join(f.cwd, "cron"), { mode: 0o700 });
    await f.save(await f.jobs([{ handle: (await f.saved())[0]!.handle, cells: { expression: "30 6 * * 1-5" } }]));
    await writeFile(join(f.cwd, "shell-jobs", "tool-check.md"), "---\nexpression: 0 9 * *\n---\nCheck", { mode: 0o600 });
    expect(await f.review({ kind: "undo" }, ["telegram", "slack"])).toMatchObject({ kind: "blocked", issues: [{ code: "candidate-invalid" }] });
    expect((await f.review({ kind: "undo" }, ["telegram", "slack"])).issues).toEqual([{ code: "candidate-invalid" }]);
    expect(await f.review({ kind: "undo" })).toMatchObject({ kind: "blocked", issues: [{ code: "cron-start-rejected", start: "shell", reason: "invalid" }] });
  });

  it("validates the candidate with the adapter loader for the next start from this shell", async () => {
    // A job file only this shell's folder has, which the agent's loader rejects.
    const f = await fixture({ cron: { jobs: [brief] }, env: { MONO_AGENT_CRON_DIR: "shell-jobs" }, durable: { MONO_AGENT_CRON_DIR: "cron" },
      folder: { "weekly-digest.md": "---\nexpression: 0 9 * *\n---\nDigest" } });
    await mkdir(join(f.cwd, "cron"), { mode: 0o700 });
    expect(await f.jobs([{ handle: (await f.saved())[0]!.handle, cells: { expression: "30 6 * * 1-5" } }]))
      .toMatchObject({ kind: "blocked", issues: [{ code: "cron-start-rejected", field: "cron.jobs", start: "shell", reason: "invalid" }] });
  });

  it("admits effort against the resulting route, including on the agent's own model", async () => {
    const f = await fixture({ cron: { jobs: [brief] } });
    const rows = keep(await f.saved());
    expect(await f.jobs([...rows, { cells: { ...brief, id: "harbor-digest", model, effort: "ultra" } }])).toMatchObject({ kind: "blocked", issues: [{ code: "effort-unsupported", field: "cron.jobs" }] });
    expect(await f.jobs([{ handle: rows[0]!.handle, cells: { effort: "ultra" } }])).toMatchObject({ kind: "blocked", issues: [{ code: "effort-unsupported", field: "cron.jobs" }] });
    expect(await f.jobs([{ handle: rows[0]!.handle, cells: { effort: "max" } }])).toMatchObject(ready);
    const pinned = await fixture({ cron: { jobs: [{ ...brief, model, effort: "high" }] } });
    expect(await pinned.jobs([{ handle: (await pinned.saved())[0]!.handle, cells: { effort: "ultra" } }])).toMatchObject({ kind: "blocked", issues: [{ code: "effort-unsupported" }] });
  });

  it("admits an inherited effort against the primary model the same draft saves", async () => {
    const f = await fixture({ cron: { jobs: [brief] } });
    const [row] = await f.saved();
    const edits = (effort: string): SettingsV2Intent => ({ kind: "edit", basic: [{ kind: "set", field: "runtime.model", value: "openai-codex:gpt-6.1-sol" }],
      edits: [{ kind: "rows", field: "cron.jobs", rows: [{ handle: row!.handle, cells: { effort } }] }] });
    // Terra advertises none; Sol, the primary this draft saves, does not.
    expect(await f.jobs([{ handle: row!.handle, cells: { effort: "none" } }])).toMatchObject(ready);
    expect(await f.review(edits("none"))).toMatchObject({ kind: "blocked", issues: [{ code: "effort-unsupported", field: "cron.jobs" }] });
    expect(await f.review(edits("high"))).toMatchObject(ready);
  });

  it("revalidates a retained inherited effort when the draft changes the primary model", async () => {
    const f = await fixture({ cron: { jobs: [{ ...brief, effort: "none" }] } });
    const [row] = await f.saved();
    const primary = { kind: "set" as const, field: "runtime.model" as const, value: "openai-codex:gpt-6.1-sol" };
    // Terra advertises none; Sol does not. The job's own cells are unchanged.
    expect(await f.review({ kind: "edit", basic: [primary], edits: [] })).toMatchObject({ kind: "blocked", issues: [{ code: "effort-unsupported", field: "cron.jobs" }] });
    expect(await f.review({ kind: "edit", basic: [primary], edits: [{ kind: "rows", field: "cron.jobs", rows: [{ handle: row!.handle, cells: { expression: "30 6 * * 1-5" } }] }] }))
      .toMatchObject({ kind: "blocked", issues: [{ code: "effort-unsupported", field: "cron.jobs" }] });
    expect(await f.review({ kind: "edit", basic: [primary], edits: [{ kind: "rows", field: "cron.jobs", rows: [{ handle: row!.handle, cells: { effort: "high" } }] }] })).toMatchObject(ready);
    // An edited effort only the drafted primary advertises is admitted against it, not the loaded one.
    capability.sol = ["low", "max"];
    try {
      expect(await f.review({ kind: "edit", basic: [primary], edits: [{ kind: "rows", field: "cron.jobs", rows: [{ handle: row!.handle, cells: { effort: "max" } }] }] })).toMatchObject(ready);
    } finally { capability.sol = undefined; }
  });

  it("revalidates retained inherited efforts on the jobs each start loads, never on rows it does not", async () => {
    const primary = { kind: "edit" as const, basic: [{ kind: "set" as const, field: "runtime.model" as const, value: "openai-codex:gpt-6.1-sol" }], edits: [] };
    // A folder job the next managed start loads.
    const folder = await fixture({ cron: { jobs: [brief] }, durable: {}, folder: { "weekly-digest.md": "---\nexpression: 0 9 * * 1\neffort: none\n---\nDigest" } });
    expect(await folder.review(primary)).toMatchObject({ kind: "blocked", issues: [{ code: "effort-unsupported", field: "cron.jobs" }] });
    // A folder job only a start from this shell loads, on a managed worker.
    const shell = await fixture({ managed: true, cron: { jobs: [brief] }, env: { MONO_AGENT_CRON_DIR: "shell-jobs" }, durable: {},
      folder: { "weekly-digest.md": "---\nexpression: 0 9 * * 1\neffort: none\n---\nDigest" } });
    await mkdir(join(shell.cwd, "cron"), { mode: 0o700 });
    expect(await shell.review(primary)).toMatchObject({ kind: "blocked", issues: [{ code: "effort-unsupported", field: "cron.jobs" }] });
    // An environment job, with the config row it hides.
    const listed = (effort?: string) => JSON.stringify([{ id: "backup-check", expression: "15 2 * * *", prompt: "Back up Atlas.", ...(effort === undefined ? {} : { effort }) }]);
    const environment = await fixture({ cron: { jobs: [brief] }, env: { MONO_AGENT_CRON_JOBS_JSON: listed("none") } });
    expect(await environment.review(primary)).toMatchObject({ kind: "blocked", issues: [{ code: "effort-unsupported", field: "cron.jobs" }] });
    // A config row the environment list hides is not a job either start loads, and a job on its own model keeps its own route.
    const pinned = JSON.stringify([{ id: "backup-check", expression: "15 2 * * *", prompt: "Back up Atlas.", model, effort: "none" }]);
    const hidden = await fixture({ cron: { jobs: [{ ...brief, effort: "none" }] }, env: { MONO_AGENT_CRON_JOBS_JSON: pinned } });
    expect(await hidden.review(primary)).toMatchObject(ready);
    // Without a primary change, a retained effort the saved route already carries is not a new refusal.
    const kept = await fixture({ config: { runtime: { model: "openai-codex:gpt-6.1-sol" } }, cron: { jobs: [brief] },
      folder: { "weekly-digest.md": "---\nexpression: 0 9 * * 1\neffort: none\n---\nDigest" } });
    expect(await kept.jobs([{ handle: (await kept.saved())[0]!.handle, cells: { expression: "30 6 * * 1-5" } }])).toMatchObject(ready);
  });

  it("refuses an effort at Save that the capability no longer admits", async () => {
    const f = await fixture({ cron: { jobs: [brief] } });
    const plan = await f.jobs([{ handle: (await f.saved())[0]!.handle, cells: { effort: "high" } }]);
    expect(plan).toMatchObject(ready);
    capability.withdrawn = true;
    try { await expect(f.save(plan)).rejects.toMatchObject({ code: "agent_settings_conflict" }); }
    finally { capability.withdrawn = false; }
    expect((await f.file()).cron).toEqual({ jobs: [brief] });
    // A retained effort on a job a start loads is checked again at Save, against the primary model the draft saves.
    const folder = await fixture({ cron: { jobs: [brief] }, folder: { "weekly-digest.md": "---\nexpression: 0 9 * * 1\neffort: high\n---\nDigest" } });
    const primary = await folder.review({ kind: "edit", basic: [{ kind: "set", field: "runtime.model", value: "openai-codex:gpt-6.1-sol" }], edits: [] });
    expect(primary).toMatchObject(ready);
    capability.withdrawn = true;
    try { await expect(folder.save(primary)).rejects.toMatchObject({ code: "agent_settings_conflict" }); }
    finally { capability.withdrawn = false; }
    expect((await folder.file()).runtime).toEqual({ model });
  });

  it("keeps settings the console does not know on a job, and refuses any edit that would drop one, including Remove and unset", async () => {
    const f = await fixture({ cron: { jobs: [{ ...brief, promptPath: "prompts/brief.md" }, seed] } });
    const [row, other] = await f.saved();
    const refusal = { kind: "blocked", issues: [{ code: "cron-unknown-setting", field: "cron.jobs", key: "promptPath" }] };
    // Remove, and removing every row, which unsets the list.
    expect(await f.jobs([keep([other!])[0]!])).toMatchObject(refusal);
    expect(await f.jobs([])).toMatchObject(refusal);
    // A retained edit keeps the key, whichever known field it touches; the
    // agent's own loader then decides, and the review never shows the value.
    for (const cells of [{ prompt: "Summarize Harbor for Atlas." }, { expression: "30 6 * * 1-5" }]) {
      const plan = await f.jobs([{ handle: row!.handle, cells }, keep([other!])[0]!]);
      expect(plan).toMatchObject({ kind: "blocked", issues: [{ code: "candidate-invalid" }] });
      expect(JSON.stringify(plan)).not.toContain("prompts/brief.md");
    }
    const registry = expandedSettingsRegistry((scope, value) => createHash("sha256").update(`${scope}:${value}`).digest("hex"));
    const json = { cron: { jobs: [{ ...brief, promptPath: "prompts/brief.md" }, seed] } } as SettingsJson;
    const saved = registry.value("cron.jobs", json, "rev");
    const [first, second] = saved.state === "value" ? (saved.value as readonly SettingsV2Row[]).map(({ handle }) => handle) : [];
    const loaded = resolveJsonMonoAgentConfig({ cwd: f.cwd, json: { runtime: { model }, context: { identityPath: "IDENTITY.md" } } as SettingsJson });
    const evaluate = (edit: SettingsV2Edit) => registry.evaluate(json, "rev", [edit], loaded, false);
    for (const cells of [{ prompt: "Summarize Harbor for Atlas." }, { expression: "30 6 * * 1-5" }, { prompt: null }]) {
      const edited = evaluate({ kind: "rows", field: "cron.jobs", rows: [{ handle: first!, cells }, { handle: second!, cells: {} }] });
      expect(edited.issues, JSON.stringify(edited.issues)).toEqual([]);
      expect((edited.candidate.cron as { jobs: Record<string, unknown>[] }).jobs[0]).toMatchObject({ promptPath: "prompts/brief.md" });
    }
    const dropped = [{ code: "cron-unknown-setting", field: "cron.jobs", key: "promptPath" }];
    expect(evaluate({ kind: "rows", field: "cron.jobs", rows: [{ handle: second!, cells: {} }] }).issues).toEqual(dropped);
    expect(evaluate({ kind: "unset", field: "cron.jobs" }).issues).toEqual(dropped);
    // Rows without unknown keys still come and go freely.
    expect(evaluate({ kind: "rows", field: "cron.jobs", rows: [{ handle: first!, cells: {} }] }).issues).toEqual([]);
  });

  it("refuses a destination that the same draft removes from the allowed chats", async () => {
    const f = await fixture({ cron: { jobs: [seed] }, config: { telegram: { enabled: false, allowedChatIds: ["-1001234500011", "-1001234500012"] } } });
    const [row] = await f.saved();
    const plan = await f.review({ kind: "edit", basic: [], edits: [
      { kind: "rows", field: "cron.jobs", rows: [{ handle: row!.handle, cells: { notify: true, notifyConversationId: chat } }] },
      { kind: "set", field: "telegram.allowedChatIds", value: ["-1001234500012"] }] });
    expect(plan).toMatchObject({ kind: "blocked", issues: expect.arrayContaining([{ code: "destination-removed", field: "cron.jobs" }, { code: "destination-removed", field: "telegram.allowedChatIds" }]) });
    expect(await f.jobs([{ handle: row!.handle, cells: { notify: true, notifyConversationId: chat } }])).toMatchObject(ready);
  });

  it("checks a pinned destination against the audience the candidate allows, even when the draft leaves it alone", async () => {
    // The config no longer allows the chat; the running agent still offers it.
    const f = await fixture({ cron: { jobs: [seed] }, config: { telegram: { enabled: false, allowedChatIds: ["-1001234500012"] } } });
    const [row] = await f.saved();
    expect(await f.jobs([{ handle: row!.handle, cells: { notify: true, notifyConversationId: chat } }]))
      .toMatchObject({ kind: "blocked", issues: [{ code: "destination-unavailable", field: "cron.jobs" }] });
    // The saved environment's list wins over the file's, as the channel loader layers them.
    const env = await fixture({ cron: { jobs: [seed] }, config: { telegram: { enabled: false, allowedChatIds: ["-1001234500012"] } },
      durable: { MONO_AGENT_TELEGRAM_ALLOWED_CHAT_IDS: "-1001234500011" } });
    expect(await env.jobs([{ handle: (await env.saved())[0]!.handle, cells: { notify: true, notifyConversationId: chat } }])).toMatchObject(ready);
    // The channel's own parser normalizes the file's list: a padded chat ID is the same chat.
    const padded = await fixture({ cron: { jobs: [seed] }, config: { telegram: { enabled: false, allowedChatIds: [" -1001234500011 "] } } });
    expect(await padded.jobs([{ handle: (await padded.saved())[0]!.handle, cells: { notify: true, notifyConversationId: chat } }])).toMatchObject(ready);
  });

  it("matches pauses by the trimmed runtime ID without rewriting the saved one", async () => {
    const f = await fixture({ cron: { jobs: [{ ...brief, id: " morning-brief " }] }, inspect: async () => known({ "morning-brief": false }) });
    expect((await f.read()).cron?.control).toEqual({ state: "known", paused: ["morning-brief"], resumed: [] });
    expect((await f.saved())[0]).toMatchObject({ cells: { id: " morning-brief " } });
  });

  it("denies every child process, including a job's check", async () => {
    const { spawn, execFile } = await import("node:child_process");
    expect(() => spawn("node", ["scripts/check-harvest.js"])).toThrow(/actual host probe or child process/u);
    expect(() => execFile("node", ["--version"])).toThrow(/actual host probe or child process/u);
    expect(probes.splice(0)).toEqual(["node", "node"]);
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
