import { probes } from "./settings-probe-recorder.js";
import { chmod, lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { parseSettingsV2Preview, parseSettingsV2Snapshot, type SettingsV2Edit, type SettingsV2Group, type SettingsV2Preview } from "@mono-agent/channel-operator";
import { resolveConfiguredProviders, resolveJsonMonoAgentConfig } from "@mono-agent/config";
import type { SettingsJson } from "@mono-agent/contracts";
import { buildProviderModelCatalog } from "../providers/provider-model-catalog.js";
import { configuredRuntimeModels } from "../composition/runtime-routes.js";
import { effectiveSandboxBoundary } from "../service/sandbox/effective-sandbox.js";
import { createAgentSettingsService } from "../setup/agent-settings.js";
import { reviewTriggerFolders } from "../setup/settings-trigger-folders.js";
import { trustedTestScratch } from "./trusted-test-scratch.js";

const roots: string[] = [];
afterEach(async () => {
  expect(probes).toEqual([]);
  await Promise.all(roots.splice(0).map((cwd) => rm(cwd, { force: true, recursive: true })));
});
const job = (expression = "0 9 * * 1", extra = "") => `---\nexpression: '${expression}'\n${extra}---\nFictional Harbor prompt.\n`;
const endpoint = (path: string, extra = "") => `---\npath: ${path}\n${extra}---\nFictional Grove prompt.\n`;
const groups = ["trigger-folders", "cron", "webhook-endpoints"] as const;
async function fixture(options: { json?: SettingsJson; live?: Record<string, string>; saved?: Record<string, string> | null; publish?: () => Promise<void> } = {}) {
  const cwd = trustedTestScratch(".settings-folders-"); roots.push(cwd);
  const configPath = join(cwd, "mono-agent.config.json");
  const json = { runtime: { model: "openai-codex:gpt-6.1-terra" }, context: { identityPath: "IDENTITY.md" }, webhook: { enabled: true }, ...options.json };
  const bytes = JSON.stringify(json);
  await writeFile(configPath, bytes, { mode: 0o600 });
  await writeFile(join(cwd, "IDENTITY.md"), "# Atlas\n", { mode: 0o600 });
  const env = { HOME: cwd, PATH: cwd };
  const loaded = resolveJsonMonoAgentConfig({ cwd, json });
  const catalog = buildProviderModelCatalog({ configuredRoutes: configuredRuntimeModels(loaded.runtime), providers: resolveConfiguredProviders(loaded).entries });
  const service = createAgentSettingsService({ cwd, configPath, env: { ...env, ...options.live }, loaded, catalog,
    provenance: async () => "Fixture", routeInputsKnown: true, log: vi.fn(),
    readDurableEnvironment: async () => options.saved === null ? Promise.reject(new Error("unreadable")) : { env: { ...env, ...options.saved }, fingerprint: "fixture" },
    policy: { desktopHome: cwd, desktopSupported: false, inspectCronControl: async () => {
      if ((new Error().stack ?? "").includes("verifyBeforePublish")) await options.publish?.();
      return { status: "ready", overrides: new Map() };
    }, sandboxBoundary: async (config) => effectiveSandboxBoundary({ config, posture: { kind: "inactive", suppressSyntheticSandbox: false, retainedRoots: false, requiresPiNative: false, unsafeAllowUnprotectedState: false }, protectedRoots: [], registeredRootCount: 0 }) } });
  const folder = async (dir: string, files: Record<string, string> = {}) => {
    await mkdir(join(cwd, dir), { mode: 0o700 });
    for (const [file, text] of Object.entries(files)) await writeFile(join(cwd, dir, file), text, { mode: 0o600 });
  };
  const read = async (group: SettingsV2Group = "trigger-folders") => parseSettingsV2Snapshot(await service.v2.read(group));
  const review = async (edits?: readonly SettingsV2Edit[], scope: readonly SettingsV2Group[] = groups) => {
    const { version, process, revision } = await read();
    return parseSettingsV2Preview(await service.v2.preview({ version, process, revision, groups: scope,
      intent: edits === undefined ? { kind: "undo" } : { kind: "edit", basic: [], edits } }));
  };
  const save = async (plan: SettingsV2Preview) => {
    if (plan.kind !== "ready") throw new Error(JSON.stringify(plan.issues));
    return service.v2.save({ version: 2, process: plan.process, receipt: plan.receipt, confirmed: true });
  };
  return { cwd, configPath, bytes, folder, read, review, save, service };
}
const cron = (value: string): SettingsV2Edit => ({ field: "cron.dir", kind: "set", value });
const webhook = (value: string): SettingsV2Edit => ({ field: "webhook.dir", kind: "set", value });
const clearCron = { field: "cron.dir", kind: "unset" } as const;
const issue = (field: "cron.dir" | "webhook.dir", reason: string, start = "managed") => ({ code: "trigger-folder-rejected", field, reason, start });

it("reports verified file counts and default absence, not prompts or commands", async () => {
  const f = await fixture();
  await f.folder("cron", { "harbor.md": job(undefined, 'preflight: ["node", "grove-check.js"]\n'), "notes.txt": "ignore" });
  const view = await f.read();
  expect(view.fields).toEqual([
    { id: "cron.dir", saved: { state: "unset" }, folderBinding: { managed: { source: "default", state: "found", count: 1 } } },
    { id: "webhook.dir", saved: { state: "unset" }, folderBinding: { managed: { source: "default", state: "missing" } } },
  ]);
  expect(JSON.stringify(view)).not.toMatch(/grove-check|Harbor prompt/);
});

it("keeps the previous config spelling when a managed environment wins, and names a shell-only source without locking the managed field", async () => {
  const f = await fixture({ json: { cron: { dir: "harbor" } }, saved: { MONO_AGENT_CRON_DIR: "grove" }, live: { MONO_AGENT_CRON_DIR: "shell" } });
  for (const path of ["harbor", "grove", "shell"]) await f.folder(path);
  expect((await f.read()).fields[0]).toMatchObject({ saved: { value: "harbor" }, unavailable: { code: "environment" }, folderBinding: {
    managed: { source: "environment", environment: "MONO_AGENT_CRON_DIR", count: 0 }, shell: { source: "environment", environment: "MONO_AGENT_CRON_DIR", count: 0 },
  } });
  expect((await f.review([clearCron])).issues).toEqual([{ code: "environment", field: "cron.dir" }]);
  const h = await fixture({ live: { MONO_AGENT_CRON_DIR: "shell" } });
  await h.folder("shell");
  await h.folder("harbor", { "harbor.md": job() });
  expect((await h.read()).fields[0]).toMatchObject({ folderBinding: { managed: { source: "default", state: "missing" }, shell: { source: "environment", count: 0 } } });
  expect((await h.read()).fields[0]?.unavailable).toBeUndefined();
  expect((await h.review([cron("harbor")])).effects.map(({ start }) => start)).toEqual(["managed", "managed", "managed"]);
});

it("refuses an unavailable durable environment", async () => {
  const f = await fixture({ saved: null });
  expect((await f.review([webhook("grove")])).issues).toEqual([{ code: "durable-env-unavailable", field: "webhook.dir" }]);
});

it.each(["/grove", "../grove", "../unseen/../grove", "C:/grove", "missing", "world-writable", "escape-link"])("does not author %s or create missing directories", async (path) => {
  const f = await fixture();
  const outside = trustedTestScratch(".settings-other-"); roots.push(outside);
  await symlink(outside, join(f.cwd, "escape-link"));
  await f.folder("world-writable");
  await chmod(join(f.cwd, "world-writable"), 0o777);
  expect((await f.review([cron(path)])).issues).toContainEqual(issue("cron.dir", "unsafe-folder"));
  await expect(lstat(join(f.cwd, "missing"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(f.configPath, "utf8")).toBe(f.bytes);
});

it("locks an oversized binding and refuses attaching one without truncation", async () => {
  const f = await fixture({ json: { cron: { dir: "harbor" } } });
  await f.folder("harbor", { "oversize.md": "x".repeat(65_537) });
  expect((await f.read()).fields[0]).toMatchObject({ unavailable: { code: "collection-too-large" }, folderBinding: { managed: { state: "oversized" } } });
  expect((await f.review([clearCron])).issues).toContainEqual(issue("cron.dir", "oversized-folder"));
  await f.folder("grove", Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`job${i}.md`, job()])));
  expect((await f.review([webhook("grove")])).issues).toContainEqual(issue("webhook.dir", "oversized-folder"));
});

it("keeps a trusted absolute value on unrelated edits and allows clearing it without writing Markdown", async () => {
  const f = await fixture({ json: { cron: { dir: "." } } });
  const doc = JSON.parse(f.bytes);
  doc.cron.dir = join(f.cwd, "harbor");
  await writeFile(f.configPath, JSON.stringify(doc));
  await f.folder("harbor", { "harbor.md": job() });
  expect((await f.read()).fields[0]).toMatchObject({ saved: { value: doc.cron.dir }, folderBinding: { kept: true } });
  const other = await f.review([{ kind: "set", field: "providers.piNative.piMaxRetries", value: 3 }]);
  await f.save(other);
  expect(JSON.parse(await readFile(f.configPath, "utf8")).cron.dir).toBe(doc.cron.dir);
  await f.save(await f.review([clearCron]));
  expect(JSON.parse(await readFile(f.configPath, "utf8")).cron?.dir).toBeUndefined();
  expect(await readFile(join(f.cwd, "harbor/harbor.md"), "utf8")).toBe(job());
});

it("lets an invalid previous Markdown binding be replaced by an existing inside folder", async () => {
  const f = await fixture({ json: { cron: { dir: "not-there" } } });
  await f.folder("grove", { "grove.md": job() });
  expect((await f.read()).fields[0]).toMatchObject({ folderBinding: { kept: true, managed: { state: "unsafe", source: "config" } } });
  await f.save(await f.review([cron("grove")]));
  expect(JSON.parse(await readFile(f.configPath, "utf8")).cron.dir).toBe("grove");
});

it("names a shell-only duplicate of a disabled job and validates folder schedules and combined bounds", async () => {
  const inline = { id: "grove", enabled: false, expression: "0 9 * * 1", prompt: "Fictional Grove" };
  const f = await fixture({ live: { MONO_AGENT_CRON_JOBS_JSON: JSON.stringify([inline]) } });
  await f.folder("grove", { "grove.md": job() });
  expect((await f.review([cron("grove")])).issues).toEqual([issue("cron.dir", "duplicate-job", "shell")]);
  await f.folder("bad", { "harbor.md": job("definitely invalid") });
  expect((await f.review([cron("bad")])).issues).toContainEqual(issue("cron.dir", "invalid"));
  await f.folder("many", Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`job${i}.md`, job()])));
  expect((await f.review([cron("many")])).issues).toContainEqual(issue("cron.dir", "too-many-jobs", "shell"));
});

it.each([
  { path: "/Hooks/Grove", inline: "/hooks/grove", reason: "duplicate-endpoint" },
  { path: "/hooks/grove", inline: "/hooks/{:id}", reason: "path-overlap" },
  { path: "/hooks/requests/harbor", inline: "/hooks/atlas", reason: "path-overlap" },
  { path: "/webhook/invoke", inline: undefined, reason: "path-overlap" },
  { path: "/hooks/grove", inline: "/intake", name: "grove", reason: "duplicate-endpoint" },
])("compares a new folder route $path against $inline even with disabled rows", async ({ path, inline, name, reason }) => {
  const f = await fixture({ json: { webhook: { enabled: true, ...(inline === undefined ? {} : { endpoints: [{ name: name ?? "atlas", path: inline, enabled: false }] }) } } });
  await f.folder("harbor", { "grove.md": endpoint(path) });
  expect((await f.review([webhook("harbor")])).issues).toContainEqual(issue("webhook.dir", reason));
});

it("reviews additions, removals, preflight presence, same-ID schedule and built-in replacement in both directions", async () => {
  const f = await fixture();
  await f.folder("cron", { "harbor.md": job(), "atlas.md": job() });
  await f.folder("grove-jobs", { "grove.md": job(undefined, 'preflight: ["node", "grove-check.js"]\n'), "atlas.md": job("0 10 * * 1") });
  await f.folder("grove-endpoints", { "grove.md": endpoint("/hooks/grove") });
  const review = await f.review([cron("grove-jobs"), webhook("grove-endpoints")]);
  expect(review).toMatchObject({ kind: "ready", effects: expect.arrayContaining([
    { code: "folder-jobs-added", channel: "cron", start: "managed", count: 1, names: ["grove"] },
    { code: "folder-jobs-removed", channel: "cron", start: "managed", count: 1, names: ["harbor"] },
    { code: "preflight-armed", channel: "cron", start: "managed", count: 1, names: ["grove"] },
    expect.objectContaining({ code: "trigger-schedule-changed", start: "managed", schedules: [expect.objectContaining({ name: "atlas" })] }),
    { code: "builtin-endpoint-changed", channel: "webhook-endpoints", builtin: "replaced", start: "managed" },
  ]) });
  expect(JSON.stringify(review)).not.toMatch(/grove-check|Fictional Harbor/);
  await f.save(review);
  const older = await f.review(undefined, ["cron", "webhook-endpoints"]);
  expect(older).toMatchObject({ kind: "ready", changes: [], effects: [{ code: "other-config-restored" }] });
  const undo = await f.review();
  expect(undo.effects).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: "folder-jobs-removed", names: ["grove"] }),
    expect.objectContaining({ code: "folder-endpoints-stopped", names: ["grove"] }),
    expect.objectContaining({ code: "builtin-endpoint-changed", builtin: "returns" }),
  ]));
  await f.save(undo);
  expect(await readFile(f.configPath, "utf8")).toBe(f.bytes);
});

it.each(["cron", "grove"])("binds the previous and proposed manifests to Save and Undo (%s)", async (dir) => {
  const f = await fixture();
  await f.folder("cron", { "atlas.md": job() });
  await f.folder("grove", { "atlas.md": job() });
  const file = join(f.cwd, dir, "atlas.md");
  const edit = await f.review([cron("grove")]);
  await writeFile(file, `${job()}Changed prompt only.`);
  await expect(f.save(edit)).rejects.toMatchObject({ code: "agent_settings_conflict" });
  await f.save(await f.review([cron("grove")]));
  const undo = await f.review();
  await writeFile(file, `${job()}Another changed prompt.`);
  await expect(f.save(undo)).rejects.toMatchObject({ code: "agent_settings_conflict" });
  expect(JSON.parse(await readFile(f.configPath, "utf8")).cron.dir).toBe("grove");
});

it("checks the previous folder again after the last async publication hook", async () => {
  const f = await fixture({ publish: async () => { await writeFile(join(f.cwd, "cron/atlas.md"), `${job()}Late prompt.`); } });
  await f.folder("cron", { "atlas.md": job() });
  await f.folder("grove", { "atlas.md": job() });
  await expect(f.save(await f.review([cron("grove")]))).rejects.toMatchObject({ code: "agent_settings_conflict" });
  expect(await readFile(f.configPath, "utf8")).toBe(f.bytes);
});

it("declines folder writes without the negotiated settings scope and does not author an empty string", async () => {
  const f = await fixture();
  await f.folder("grove");
  await expect(f.review([cron("grove")], ["cron", "webhook-endpoints"])).rejects.toMatchObject({ code: "agent_settings_unsupported" });
  await expect(f.review([cron("")])).rejects.toMatchObject({ code: "agent_settings_invalid" });
  expect(await readFile(f.configPath, "utf8")).toBe(f.bytes);
});

it("checks the shell's endpoints, including its legacy and environment list rows", async () => {
  const shell = { MONO_AGENT_WEBHOOK_PATH: "/hooks/{:id}", MONO_AGENT_WEBHOOK_PROMPT: "Fictional relay." };
  const f = await fixture({ live: shell });
  await f.folder("harbor", { "grove.md": endpoint("/hooks/grove") });
  expect((await f.review([webhook("harbor")])).issues).toEqual([issue("webhook.dir", "path-overlap", "shell")]);
  const g = await fixture({ live: { MONO_AGENT_WEBHOOK_ENDPOINTS_JSON: JSON.stringify([{ name: "grove", path: "/grove" }]) } });
  await g.folder("harbor", { "grove.md": endpoint("/hooks/grove") });
  expect((await g.review([webhook("harbor")])).issues).toEqual([issue("webhook.dir", "duplicate-endpoint", "shell")]);
});

it("uses each start's listener state and retains configured path changes for non-accepting endpoints", async () => {
  const f = await fixture({ live: { MONO_AGENT_WEBHOOK_ENABLED: "false" } });
  await f.folder("webhook", { "grove.md": endpoint("/hooks/grove") });
  await f.folder("atlas", { "grove.md": endpoint("/hooks/atlas") });
  expect((await f.review([webhook("atlas")])).effects).toEqual([
    { code: "endpoint-path-changed", channel: "webhook-endpoints", start: "managed", count: 1, paths: [{ name: "grove", before: "/hooks/grove", after: "/hooks/atlas" }] },
    { code: "endpoint-path-changed", channel: "webhook-endpoints", start: "shell", count: 1, paths: [{ name: "grove", before: "/hooks/grove", after: "/hooks/atlas" }] },
  ]);
});

it("does not bind a malformed listener pattern even when other patterns have disjoint prefixes", async () => {
  const f = await fixture({ json: { webhook: { enabled: true, endpoints: [{ name: "atlas", path: "/hooks/:id" }] } } });
  await f.folder("harbor", { "grove.md": endpoint("/grove[abc]") });
  expect((await f.review([webhook("harbor")])).issues).toEqual([issue("webhook.dir", "invalid")]);
});

it("checks the previous refusal at publication so a missing folder cannot be repaired behind Review", async () => {
  const f = await fixture({ json: { cron: { dir: "missing" } }, publish: async () => { await f.folder("missing"); } });
  await f.folder("grove");
  await expect(f.save(await f.review([cron("grove")]))).rejects.toMatchObject({ code: "agent_settings_conflict" });
  expect(await readFile(f.configPath, "utf8")).toBe(f.bytes);
});


it("feeds the verified bytes only to the same binding the adapter resolved", async () => {
  const f = await fixture();
  await f.folder("grove", { "atlas.md": job() });
  const proof = await reviewTriggerFolders("cron", {}, { cron: { dir: "grove" } }, { cwd: f.cwd, env: {} }, [{}]);
  const proposed = proof.reviews[0]!.proposed;
  expect((await proposed.readFolder({ path: join(f.cwd, "grove"), explicit: true }))[0]?.bytes.toString()).toBe(job());
  await expect(proposed.readFolder({ path: join(f.cwd, "harbor"), explicit: true })).rejects.toThrow();
  await expect(proposed.readFolder({ path: join(f.cwd, "grove"), explicit: false })).rejects.toThrow();
});


it("refuses an absolute spelling or parent escape even when it resolves back inside", async () => {
  const f = await fixture();
  await f.folder("grove");
  for (const path of [join(f.cwd, "grove"), `../${basename(f.cwd)}/grove`]) {
    expect((await f.review([cron(path)])).issues).toEqual([issue("cron.dir", "unsafe-folder")]);
  }
  expect((await f.review([cron("grove/../grove")])).kind).toBe("ready");
});


it("discloses a same-ID preflight on a folder move, including a disabled job", async () => {
  const f = await fixture();
  const check = 'preflight: ["node", "grove-check.js"]\n';
  await f.folder("cron", { "grove.md": job(undefined, "enabled: false\n"), "harbor.md": job(undefined, check) });
  await f.folder("atlas", { "grove.md": job(undefined, `enabled: false\n${check}`), "harbor.md": job(undefined, check) });
  const plan = await f.review([cron("atlas")]);
  expect(plan.kind).toBe("ready");
  expect(plan.effects).toEqual([{ code: "preflight-armed", channel: "cron", start: "managed", count: 2, names: ["grove", "harbor"] }]);
  expect(JSON.stringify(plan)).not.toContain("grove-check");
});

it("discloses configured schedule, destination and model for a disabled same-ID job", async () => {
  const f = await fixture();
  await f.folder("cron", { "grove.md": job("0 9 * * 1", "enabled: false\nmodel: openai-codex:gpt-6.1-terra\n") });
  await f.folder("atlas", { "grove.md": job("0 10 * * 1", "enabled: false\nnotify: true\nnotifyConversationId: web:new\nmodel: openai-codex:gpt-6.1-sol\n") });
  const plan = await f.review([cron("atlas")]);
  expect(plan.kind).toBe("ready");
  expect(plan.effects).toEqual([
    { code: "trigger-schedule-changed", channel: "cron", start: "managed", count: 1, schedules: [
      { name: "grove", before: { expression: "0 9 * * 1", timezone: "UTC" }, after: { expression: "0 10 * * 1", timezone: "UTC" } }] },
    { code: "notification-destination-changed", channel: "cron", start: "managed", count: 1, targets: [
      { name: "grove", before: { kind: "off" }, after: { kind: "chosen", label: "New web conversation" } }] },
    { code: "trigger-route-changed", channel: "cron", start: "managed", count: 1, routes: [
      { name: "grove", before: { model: "openai-codex:gpt-6.1-terra" }, after: { model: "openai-codex:gpt-6.1-sol" } }] },
  ]);
});

it("discloses configured path, mode, destination and model for a disabled same-ID endpoint", async () => {
  const f = await fixture();
  await f.folder("webhook", { "grove.md": endpoint("/hooks/grove", "enabled: false\nmode: sync\nmodel: openai-codex:gpt-6.1-terra\n") });
  await f.folder("atlas", { "grove.md": endpoint("/hooks/atlas", "enabled: false\nmode: async\nnotify: true\nnotifyConversationId: web:new\nmodel: openai-codex:gpt-6.1-sol\n") });
  const plan = await f.review([webhook("atlas")]);
  expect(plan.kind).toBe("ready");
  expect(plan.effects).toEqual([
    { code: "endpoint-path-changed", channel: "webhook-endpoints", start: "managed", count: 1, paths: [
      { name: "grove", before: "/hooks/grove", after: "/hooks/atlas" }] },
    { code: "endpoint-mode-changed", channel: "webhook-endpoints", start: "managed", count: 1, modes: [
      { name: "grove", before: "sync", after: "async" }] },
    { code: "notification-destination-changed", channel: "webhook-endpoints", start: "managed", count: 1, targets: [
      { name: "grove", before: { kind: "off" }, after: { kind: "chosen", label: "New web conversation" } }] },
    { code: "trigger-route-changed", channel: "webhook-endpoints", start: "managed", count: 1, routes: [
      { name: "grove", before: { model: "openai-codex:gpt-6.1-terra" }, after: { model: "openai-codex:gpt-6.1-sol" } }] },
  ]);
});

it("projects only the winning Webhook environment name, even for an unsafe value", async () => {
  const f = await fixture({ saved: { MONO_AGENT_WEBHOOK_DIR: "unreflected-folder" } });
  const view = await f.read();
  expect(view.fields[1]).toMatchObject({ unavailable: { code: "environment" }, folderBinding: {
    managed: { source: "environment", environment: "MONO_AGENT_WEBHOOK_DIR", state: "unsafe" },
  } });
  expect(JSON.stringify(view)).not.toContain("unreflected-folder");
});

it("distinguishes a kept absolute spelling inside from a trusted binding outside", async () => {
  const outside = trustedTestScratch(".settings-other-"); roots.push(outside);
  const f = await fixture({ json: { cron: { dir: outside } } });
  expect((await f.read()).fields[0]).toMatchObject({ folderBinding: { kept: true, outside: true, managed: { source: "config", state: "found" } } });
  await f.folder("atlas");
  const doc = JSON.parse(f.bytes);
  doc.cron.dir = join(f.cwd, "atlas");
  await writeFile(f.configPath, JSON.stringify(doc));
  const binding = (await f.read()).fields[0]!.folderBinding!;
  expect(binding.kept).toBe(true);
  expect(binding.outside).toBeUndefined();
});
