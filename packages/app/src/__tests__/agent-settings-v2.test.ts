import { chmod, link, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { basename, delimiter, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { parseSettingsV2Preview, parseSettingsV2Snapshot, type SettingsV2Edit, type SettingsV2Intent, type SettingsV2Preview } from "@mono-agent/channel-operator";
import { resolveConfiguredProviders, resolveJsonMonoAgentConfig } from "@mono-agent/config";
import { readSettingsJson } from "@mono-agent/contracts";
import { buildProviderModelCatalog } from "../providers/provider-model-catalog.js";
import { configuredRuntimeModels } from "../composition/runtime-routes.js";
import { effectiveSandboxBoundary } from "../service/sandbox/effective-sandbox.js";
import { createAgentSettingsService } from "../setup/agent-settings.js";
import { createCapabilityActionsService } from "../setup/capability-actions.js";
import { evaluateSettingsInverse, type SettingsPolicyInput } from "../setup/agent-settings-v2-policy.js";
import { cuaDriverCandidates, resolveCuaDriverCommand } from "../host/computer-use.js";
import { settingsPathTrust } from "../setup/settings-path-trust.js";

const roots: string[] = [];
const probes = vi.hoisted(() => [] as string[]);
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  const guard = <T>(method: T) => new Proxy(method as (...args: unknown[]) => unknown, { apply(target, owner, args) {
    const name = basename(String(args[0]));
    if (["launchctl", "ps", "sysctl", "codesign", "cua-driver", "srt", "bwrap", "sandbox-exec", "chromium"].includes(name)) {
      probes.push(name); throw new Error("An actual host probe is forbidden in a settings review.");
    }
    return Reflect.apply(target, owner, args);
  } }) as T;
  return { ...actual, execFile: guard(actual.execFile), execFileSync: guard(actual.execFileSync), spawn: guard(actual.spawn), spawnSync: guard(actual.spawnSync) };
});
afterEach(async () => {
  await Promise.all(roots.splice(0).map((cwd) => rm(cwd, { force: true, recursive: true })));
  expect(probes.splice(0)).toEqual([]);
});
const model = "openai-codex:gpt-6.1-terra";
async function fixture(extra = {}, options: { retained?: boolean; desktop?: boolean; policy?: Partial<SettingsPolicyInput> } = {}) {
  const parent = await realpath(process.cwd());
  const cwd = await mkdtemp(join(parent, ".worklab-b2a-")); roots.push(cwd);
  const configPath = join(cwd, "mono-agent.config.json");
  const config = { runtime: { model }, context: { identityPath: "IDENTITY.md" }, tools: { allowedTools: ["Read", "LegacyShell"], disallowedTools: ["Bash"] }, ...extra };
  const bytes = `\r\n${JSON.stringify(config)}\r\n`;
  await writeFile(configPath, bytes, { mode: 0o600 });
  await writeFile(join(cwd, "IDENTITY.md"), "# Atlas\n", { mode: 0o600 });
  const loaded = resolveJsonMonoAgentConfig({ cwd, json: config });
  const catalog = buildProviderModelCatalog({ configuredRoutes: configuredRuntimeModels(loaded.runtime), providers: resolveConfiguredProviders(loaded).entries });
  let retained = options.retained ? [join(cwd, ".mono-agent", "process-jobs")] : [];
  const loadPeers = vi.fn(async () => ["grove", "harbor", "unrepresentable-source!", ...Array.from({ length: 140 }, (_, i) => `peer-${i}`)]);
  const env = { HOME: cwd, PATH: cwd };
  const service = createAgentSettingsService({ cwd, configPath, env, loaded, catalog, provenance: async () => "Fixture", routeInputsKnown: true,
    log: vi.fn(), policy: { desktopHome: cwd, desktopSupported: options.desktop ?? false, getuid: () => process.getuid!(), peerIdentities: loadPeers,
      sandboxBoundary: async (config) => effectiveSandboxBoundary({ config, posture: { kind: "inactive", suppressSyntheticSandbox: false, retainedRoots: retained.length > 0, requiresPiNative: false, unsafeAllowUnprotectedState: false }, protectedRoots: retained }),
      ...options.policy,
    } });
  const review = async (intent: SettingsV2Intent) => {
    const { version, process, revision } = await service.v2.read("delegation");
    return parseSettingsV2Preview(await service.v2.preview({ version, process, revision, intent }));
  };
  const edit = (edits: readonly SettingsV2Edit[]) => review({ kind: "edit", basic: [], edits });
  const save = async (plan: SettingsV2Preview) => {
    if (plan.kind !== "ready") throw new Error(`Not ready: ${JSON.stringify(plan.issues)}`);
    return service.v2.save({ version: 2, process: plan.process, receipt: plan.receipt, confirmed: true });
  };
  return { service, review, edit, save, bytes, cwd, configPath, config, env, loadPeers, retain: () => { retained = [join(cwd, "retained")]; } };
}

it("combines the two generations of fields in one review; binds v2 receipts and reviews exact inverse effects", async () => {
  const f = await fixture();
  const group = parseSettingsV2Snapshot(await f.service.v2.read("tools"));
  expect(group.revision).toBe((await f.service.read()).revision);
  expect(group).toMatchObject({ callableTools: ["Read"], knownTools: expect.arrayContaining(["Bash", "Read"]) });
  expect(group.knownTools).not.toContain("LegacyShell");
  const plan = await f.review({ kind: "edit", basic: [{ kind: "set", field: "agent.name", value: "Atlas" }], edits: [{ kind: "set", field: "sandbox.network.mode", value: "none" }] });
  expect(plan).toMatchObject({ kind: "ready", sandbox: { configured: "native", effective: "unprobed", network: "none", fallback: "fail-closed" }, effects: [{ code: "sandbox-defaults" }], basicChanges: [{ field: "agent.name" }] });
  if (plan.kind !== "ready") return;
  await expect(f.service.save({ version: 1, process: plan.process, receipt: plan.receipt, confirmed: true })).rejects.toMatchObject({ code: "agent_settings_expired" });
  await expect(f.save(plan)).resolves.toMatchObject({ version: 2, kind: "saved" });
  const legacy = await f.service.read();
  expect(legacy.undo).toBe("invalid");
  expect(await f.service.preview({ version: 1, process: legacy.process, revision: legacy.revision, intent: { kind: "undo" } })).toMatchObject({ kind: "blocked", issues: [{ code: "undo-unavailable" }] });
  expect((await f.service.v2.read("sandbox")).undo).toBe("requires-v2-review");
  const actions = createCapabilityActionsService({ cwd: f.cwd, configPath: f.configPath, env: f.env });
  const { process } = await actions.read();
  await expect(actions.preview({ action: "config-undo", process })).rejects.toMatchObject({ code: "capability_action_invalid" });
  await expect(actions.save({ action: "config-undo", process, expectedVersion: (await readSettingsJson(f.configPath)).version, confirmed: true })).rejects.toMatchObject({ code: "capability_action_invalid" });
  const inverse = await f.review({ kind: "undo" });
  expect(inverse).toMatchObject({ kind: "ready", effects: [{ code: "sandbox-weakened" }, { code: "network-expanded" }] });
  await expect(f.save(inverse)).resolves.toMatchObject({ kind: "undone" });
  expect(await readFile(f.configPath, "utf8")).toBe(f.bytes);
  await expect(readFile(`${f.configPath}.bak`)).rejects.toMatchObject({ code: "ENOENT" });
});

it("gates the old Enable writer and preserves unset/empty/wildcard and denies in the v2 preset", async () => {
  for (const allowedTools of [undefined, [], ["*"], ["Read", "LegacyShell"]] as const) {
    const f = await fixture({ tools: { allowedTools, disallowedTools: ["Bash"] } });
    const actions = createCapabilityActionsService({ cwd: f.cwd, configPath: f.configPath, env: f.env });
    const { process } = await actions.read();
    await expect(actions.save({ action: "subagents-enable", process, expectedVersion: (await readSettingsJson(f.configPath)).version, confirmed: true })).rejects.toMatchObject({ code: "capability_action_unavailable" });
    const review = await f.review({ kind: "subagents-enable" });
    expect(review).toMatchObject({ kind: "ready", effects: expect.arrayContaining([{ code: "delegation-expanded" }]) });
    await f.save(review);
    expect(JSON.parse(await readFile(f.configPath, "utf8")).tools).toEqual({ ...(allowedTools === undefined ? {} : { allowedTools: (allowedTools as readonly string[]).includes("*") ? ["*"] : [...allowedTools, "Agent"] }), disallowedTools: ["Bash"] });
    expect(await f.review({ kind: "subagents-enable" })).toMatchObject({ kind: "no-op" });
  }
  const denied = await fixture({ tools: { allowedTools: ["Read"], disallowedTools: ["Agent"] } });
  expect(await denied.review({ kind: "subagents-enable" })).toMatchObject({ kind: "blocked", issues: [{ code: "needs-agent-tools", field: "subagents.enabled" }] });
});

it("replaces a hidden inline prompt with a keyed digest, preserves other cells, and refuses stale row handles", async () => {
  const f = await fixture({ subagents: { definitions: [{ name: "researcher", prompt: "Fictional hidden prior instructions.", description: "Research helper", timeoutMs: 12000 }] } });
  const snapshot = await f.service.v2.read("delegation");
  const field = snapshot.fields.find(({ id }) => id === "subagents.definitions")!;
  expect(JSON.stringify(snapshot)).not.toContain("hidden prior instructions");
  const handle = (field.saved.state === "value" ? field.saved.value : []) as readonly { handle: string }[];
  const edit = { kind: "rows", field: "subagents.definitions", rows: [{ handle: handle[0]!.handle, cells: { prompt: "Fictional replacement\nwith two lines." } }] } as const;
  const plan = await f.edit([edit]);
  expect(plan.issues).toEqual([]);
  expect(plan.kind).toBe("ready");
  expect(JSON.stringify(plan)).not.toContain("Fictional replacement");
  expect(plan.changes[0]?.after).toMatchObject({ value: [{ cells: { prompt: { digest: expect.stringMatching(/^[a-f0-9]{12}$/u), bytes: Buffer.byteLength("Fictional replacement\nwith two lines.") } } }] });
  await f.save(plan);
  expect(JSON.parse(await readFile(f.configPath, "utf8")).subagents.definitions).toEqual([{ name: "researcher", description: "Research helper", prompt: "Fictional replacement\nwith two lines.", timeoutMs: 12000 }]);
  expect(await f.edit([edit])).toMatchObject({ kind: "blocked", issues: [{ code: "unknown-row", field: "subagents.definitions" }] });
  await expect(f.edit([{ ...edit, rows: [{ cells: { prompt: "é".repeat(4097) } }] }])).rejects.toMatchObject({ code: "agent_settings_prompt_too_large" });
});

it("attests MCP identity without returning its internals and refuses drift after Review", async () => {
  const f = await fixture();
  const mcp = join(f.cwd, "servers.json");
  const doc = { mcpServers: { grove: { command: "/fictional/command", args: ["private-fixture-arg"], env: { EXAMPLE: "private-fixture-env" } }, harbor: { url: "https://example.com/mcp", headers: { example: "private-fixture-header" } } } };
  await writeFile(mcp, JSON.stringify(doc), { mode: 0o600 });
  const edit = { kind: "set", field: "tools.mcpConfigPath", value: "servers.json" } as const;
  const review = await f.edit([edit, { kind: "set", field: "tools.mcpRequestContextServers", value: ["grove"] }]);
  expect(review).toMatchObject({ kind: "ready", restartUnavailable: "mcp-binding-changed", effects: [{ code: "mcp-exposure" }, { code: "mcp-context" }] });
  expect(JSON.stringify(review)).not.toContain("private-fixture");
  await writeFile(mcp, JSON.stringify({ ...doc, mcpServers: { ...doc.mcpServers, grove: { command: "/fictional/different" } } }));
  await expect(f.save(review)).rejects.toMatchObject({ code: "agent_settings_conflict" });
  expect(await readFile(f.configPath, "utf8")).toBe(f.bytes);
  await unlink(mcp);
  const missing = await f.edit([edit]);
  await symlink("IDENTITY.md", mcp);
  expect(await f.edit([edit])).toEqual(missing);
  expect(missing).toMatchObject({ kind: "blocked", issues: [{ code: "unsafe-path" }] });
});

it("refuses unsafe file and executable paths uniformly and never executes them", async () => {
  const f = await fixture({}, { desktop: true });
  const driver = join(f.cwd, "cua-driver");
  const request = (command: string) => f.edit([{ kind: "set", field: "tools.computerUse.backend", value: "cua-driver" }, { kind: "set", field: "tools.computerUse.command", value: command }]);
  const missing = await request("cua-driver");
  expect(missing).toMatchObject({ kind: "blocked", issues: [{ code: "unsafe-path" }] });
  await writeFile(driver, "#!/bin/sh\nexit 41\n", { mode: 0o775 });
  await chmod(driver, 0o775);
  expect(await request("cua-driver")).toEqual(missing);
  await chmod(driver, 0o700);
  expect(await request("./cua-driver")).toEqual(missing);
  expect(await request("cua-driver --version")).toEqual(missing);
  expect(await request(driver)).toMatchObject({ kind: "ready", effects: [{ code: "desktop-enabled" }] });
  expect(await request("cua-driver")).toMatchObject({ kind: "ready", effects: [{ code: "desktop-enabled" }] });
  await symlink(driver, join(f.cwd, "linked-cua"));
  expect(await request("linked-cua")).toMatchObject({ kind: "ready", effects: [{ code: "desktop-enabled" }] });
  await link(driver, join(f.cwd, "second-link"));
  expect(await request(driver)).toEqual(missing);
  await mkdir(join(f.cwd, "writable"), { mode: 0o770 });
  await chmod(join(f.cwd, "writable"), 0o777);
  f.env.PATH = [join(f.cwd, "writable"), f.cwd].join(delimiter);
  expect(await request("linked-cua")).toEqual(missing);
  await expect(settingsPathTrust().attest(join(f.cwd, "writable"), "directory")).rejects.toThrow("Unsafe or missing settings path.");
});

it("reports retained jobs, refuses network edits while off, and binds effect drift", async () => {
  const f = await fixture({ sandbox: { mode: "native", network: { mode: "none" } } }, { retained: true });
  const off = { kind: "set", field: "sandbox.mode", value: "off" } as const;
  const network = { kind: "set", field: "sandbox.network.mode", value: "all" } as const;
  expect(await f.edit([off, network])).toMatchObject({ kind: "blocked", issues: [{ code: "inapplicable", field: "sandbox.network.mode" }] });
  const plan = await f.edit([off]);
  expect(plan).toMatchObject({ kind: "ready", effects: expect.arrayContaining([{ code: "retained-job-protection", count: 1 }]), sandbox: { configured: "off", retainedJobs: 1, fallback: "fail-closed" } });
  f.retain();
  await expect(f.save(plan)).rejects.toMatchObject({ code: "agent_settings_conflict" });
  await f.save(await f.edit([off]));
  expect((await f.service.v2.read("sandbox")).fields).toEqual(expect.arrayContaining([{ id: "sandbox.network.mode", saved: { state: "value", value: "none" }, unavailable: { code: "protection-off", target: "sandbox" } }]));
});

it("bounds peer identities and treats an alias replacement as remove + add", async () => {
  const f = await fixture({ peers: { research: { sourceId: "offline-source" } } });
  const snapshot = parseSettingsV2Snapshot(await f.service.v2.read("delegation"));
  expect(snapshot.peers).toHaveLength(128);
  expect(snapshot.peers).not.toContain("offline-source");
  expect(snapshot.peers).not.toContain("unrepresentable-source!");
  const review = await f.edit([{ kind: "rows", field: "peers", rows: [{ cells: { alias: "grove", sourceId: "offline-source" } }] }]);
  expect(review).toMatchObject({ kind: "ready", effects: [{ code: "peer-audience" }, { code: "peer-alias-retained" }] });
  await f.save(review);
  expect(JSON.parse(await readFile(f.configPath, "utf8")).peers).toEqual({ grove: { sourceId: "offline-source" } });
});

it("retains oversized collections and raw model row spelling without treating profile order as editable", async () => {
  const old = ["openai-codex:gpt-6.1-sol", { name: "quick", model }];
  const f = await fixture({ subagents: { models: old }, tools: { allowedTools: Array.from({ length: 33 }, (_, i) => `Retained${i}`) } });
  const snapshot = await f.service.v2.read("delegation");
  const saved = snapshot.fields.find(({ id }) => id === "subagents.models")?.saved;
  if (saved?.state !== "value" || !Array.isArray(saved.value)) throw new Error("Expected model rows.");
  const rows = [...saved.value].reverse().map(({ handle }) => ({ handle, cells: {} }));
  await f.save(await f.edit([{ kind: "rows", field: "subagents.models", rows }]));
  const config = JSON.parse(await readFile(f.configPath, "utf8"));
  expect(config.subagents.models).toEqual([...old].reverse());
  expect(config.tools.allowedTools).toHaveLength(33);
  expect((await f.service.v2.read("tools")).fields).toEqual(expect.arrayContaining([{ id: "tools.allowedTools", saved: { state: "oversized", count: 33 }, unavailable: { code: "collection-too-large" } }]));
  expect(await f.edit([{ kind: "unset", field: "tools.allowedTools" }])).toMatchObject({ kind: "blocked", issues: [{ code: "collection-too-large", field: "tools.allowedTools" }] });
});

it("repairs an unmatched host fallback opt-in as one choice without touching other sandbox settings", async () => {
  const f = await fixture({ sandbox: { mode: "native", network: { mode: "none" } } });
  await writeFile(f.configPath, JSON.stringify({ ...f.config, sandbox: { mode: "native", network: { mode: "none" }, fallback: "unsafe-host-process" } }));
  expect((await f.service.v2.read("sandbox")).fields.find(({ id }) => id === "sandbox.fallback")?.saved.state).toBe("invalid");
  const plan = await f.edit([{ kind: "set", field: "sandbox.fallback", value: "unsafe-host-process" }]);
  expect(plan).toMatchObject({ kind: "ready", effects: [{ code: "sandbox-weakened" }] });
  await f.save(plan);
  expect(JSON.parse(await readFile(f.configPath, "utf8")).sandbox).toEqual({ mode: "native", network: { mode: "none" }, fallback: "unsafe-host-process", unsafeAllowHostProcess: true });
});

it("reports profile and inline grants beyond the parent allow list in both review directions", async () => {
  const f = await fixture({ tools: { allowedTools: ["Read", "Agent"], disallowedTools: ["Exec"] },
    subagents: { enabled: true, definitions: [{ name: "researcher", prompt: "Fictional instructions", description: "Research helper", allowedTools: ["Read", "Bash"], disallowedTools: ["Write"] }] } });
  const effects = [{ code: "delegation-expanded" }];
  const rows = async (allowedTools: string[]) => {
    const group = await f.service.v2.read("delegation");
    const current = group.fields.find(({ id }) => id === "subagents.definitions")!.saved;
    if (current.state !== "value" || !Array.isArray(current.value)) throw new Error("Missing profiles.");
    return f.edit([{ kind: "rows", field: "subagents.definitions", rows: [{ handle: (current.value[0] as { handle: string }).handle, cells: { allowedTools } }] }]);
  };
  expect(await f.edit([{ kind: "set", field: "subagents.inline.enabled", value: true }])).toMatchObject({ kind: "ready", effects: [] });
  expect(await rows(["Read", "Bash", "Exec", "Write", "AskUser"])).toMatchObject({ kind: "ready", effects: [] });
  await f.save(await rows(["Read"]));
  const undoProfile = await f.review({ kind: "undo" });
  expect(undoProfile).toMatchObject({ kind: "ready", effects });
  expect(await rows(["Read", "Bash"])).toMatchObject({ kind: "ready", effects });
  await f.save(undoProfile);
  const widened = await f.edit([{ kind: "set", field: "subagents.inline.allowedTools", value: ["Read", "Bash", "Write", "Exec", "AskUser"] }]);
  expect(widened).toMatchObject({ kind: "ready", effects });
  await f.save(widened);
  await f.save(await f.edit([{ kind: "set", field: "subagents.inline.allowedTools", value: ["Read"] }]));
  expect(await f.review({ kind: "undo" })).toMatchObject({ kind: "ready", effects });
});

it("projects deny patterns and protects future files without attesting them", async () => {
  const f = await fixture({ sandbox: { mode: "native" } });
  const defaults = [".env", ".env.*", ".git/config", ".git/hooks/**"];
  const snapshot = parseSettingsV2Snapshot(await f.service.v2.read("sandbox"));
  expect(snapshot.fields.find(({ id }) => id === "sandbox.denyWrite")).toMatchObject({ saved: { state: "unset" }, defaultTokens: defaults });
  const add = await f.edit([{ kind: "set", field: "sandbox.denyWrite", value: [...defaults, "secrets/**", "future.env"] }]);
  expect(add).toMatchObject({ kind: "ready", effects: [] });
  await f.save(add);
  expect(JSON.parse(await readFile(f.configPath, "utf8")).sandbox.denyWrite).toEqual([...defaults, "secrets/**", "future.env"]);
  const remove = await f.edit([{ kind: "set", field: "sandbox.denyWrite", value: [...defaults.slice(1), "secrets/**", "future.env"] }]);
  expect(remove).toMatchObject({ kind: "ready", effects: [{ code: "sandbox-weakened" }] });
  for (const pattern of ["bad\u0000pattern", "../.env", "path/../secret", "C:\\path", "/notes//future", "", "secret".repeat(86)]) {
    const rejected = await f.edit([{ kind: "set", field: "sandbox.denyWrite", value: [pattern] }]);
    expect(rejected).toMatchObject({ kind: "blocked", issues: [{ code: "invalid-value", field: "sandbox.denyWrite" }], changes: [] });
    if (pattern) expect(JSON.stringify(rejected)).not.toContain(JSON.stringify(pattern));
  }
});

it("adds a normalized deny pattern beside an existing absolute entry without weakening protection", async () => {
  const absolute = "/fictional-home/atlas/private/**";
  const f = await fixture({ sandbox: { mode: "native", denyWrite: [absolute] } });
  const snapshot = await f.service.v2.read("sandbox");
  expect(snapshot.fields.find(({ id }) => id === "sandbox.denyWrite")).toMatchObject({ saved: { state: "value", value: [absolute] } });
  const added = await f.edit([{ kind: "set", field: "sandbox.denyWrite", value: [absolute, "future/"] }]);
  expect(added).toMatchObject({ kind: "ready", effects: [], changes: [{ field: "sandbox.denyWrite", after: { state: "value", value: [absolute, "future"] } }] });
  await f.save(added);
  expect(JSON.parse(await readFile(f.configPath, "utf8")).sandbox.denyWrite).toEqual([absolute, "future"]);
});

it("keeps desktop command unset when normal runtime fallback selects a trusted local install", async () => {
  const f = await fixture({}, { desktop: true });
  const local = join(f.cwd, ".local", "bin");
  await mkdir(local, { recursive: true });
  await writeFile(join(local, "cua-driver"), "#!/bin/sh\nexit 41\n", { mode: 0o700 });
  const review = await f.edit([{ kind: "set", field: "tools.computerUse.backend", value: "cua-driver" }]);
  expect(review).toMatchObject({ kind: "ready", effects: [{ code: "desktop-enabled" }], changes: [{ field: "tools.computerUse.backend" }] });
  await f.save(review);
  expect(JSON.parse(await readFile(f.configPath, "utf8")).tools.computerUse).toEqual({ backend: "cua-driver" });
  await rm(join(local, "cua-driver"));
  const unrelated = await f.edit([{ kind: "set", field: "tools.disallowedTools", value: ["Exec"] }]);
  expect(unrelated).toMatchObject({ kind: "ready", effects: [] });
  await f.save(unrelated);
  expect(await f.review({ kind: "undo" })).toMatchObject({ kind: "ready", effects: [] });
});

it("accepts root:admin Applications only with membership and rejects world-writable ancestors", async () => {
  const f = await fixture();
  const applications = join(f.cwd, "Applications"), leaf = join(applications, "cua-driver");
  await mkdir(applications);
  await writeFile(leaf, "#!/bin/sh\nexit 41\n", { mode: 0o700 });
  let directoryMode = 0o40775;
  const fixtureStat = ((path: string) => lstat(path).then((value) => path === applications ? Object.assign(value, { uid: 0, gid: 80, mode: directoryMode }) : value)) as typeof lstat;
  const account = { platform: "darwin" as const, uid: process.getuid!(), gid: 20 };
  await expect(settingsPathTrust({ ...account, groups: [20, 80] }, fixtureStat).attest(leaf, "executable")).resolves.toMatchObject({ canonical: leaf });
  await expect(settingsPathTrust({ ...account, groups: [20] }, fixtureStat).attest(leaf, "executable")).rejects.toThrow("Unsafe or missing settings path.");
  directoryMode = 0o40777;
  await expect(settingsPathTrust({ ...account, groups: [20, 80] }, fixtureStat).attest(leaf, "executable")).rejects.toThrow("Unsafe or missing settings path.");
});

it("refuses group-writable Darwin staff and wheel directories for the selected path", async () => {
  const f = await fixture();
  const directory = join(f.cwd, "group-bin");
  const driver = join(directory, "cua-driver");
  await mkdir(directory);
  await writeFile(driver, "#!/bin/sh\nexit 41\n", { mode: 0o700 });
  const uid = process.getuid!();
  for (const [owner, group] of [[uid, 20], [0, 0]]) {
    const stat = ((path: string) => lstat(path).then((value) => path === directory ? Object.assign(value, { uid: owner, gid: group, mode: 0o40775 }) : value)) as typeof lstat;
    await expect(settingsPathTrust({ platform: "darwin", uid, gid: 20, groups: [20, 80] }, stat).attest(driver, "executable")).rejects.toThrow("Unsafe or missing settings path.");
  }
});

it("accepts a proven Linux user-private group, not another member or an incomplete account roster", async () => {
  const f = await fixture();
  const directory = join(f.cwd, "group-bin");
  await mkdir(directory);
  const uid = process.getuid!(), gid = 2323;
  const stat = ((path: string) => lstat(path).then((value) => path === directory ? Object.assign(value, { uid, gid, mode: 0o40775 }) : value)) as typeof lstat;
  const account = { platform: "linux" as const, uid, gid };
  const sources = { "/etc/nsswitch.conf": "passwd: files\ngroup: files\n", "/etc/passwd": `atlas:x:${uid}:${gid}::/fictional:/bin/sh\n`, "/etc/group": `atlas:x:${gid}:\n` };
  const verify = (override: Partial<typeof sources> = {}) => settingsPathTrust(account, stat, async (path) => ({ ...sources, ...override })[path]).attest(directory, "directory");
  await expect(verify()).resolves.toMatchObject({ canonical: directory });
  for (const override of [
    { "/etc/group": `staff:x:${gid}:\n` },
    { "/etc/group": `atlas:x:${gid}:grove\n` },
    { "/etc/passwd": sources["/etc/passwd"] + `grove:x:${uid + 1}:${gid}::/fictional:/bin/sh\n` },
    { "/etc/nsswitch.conf": "passwd: files sss\ngroup: files\n" },
    { "/etc/nsswitch.conf": sources["/etc/nsswitch.conf"] + "initgroups: ldap\n" },
  ]) await expect(verify(override)).rejects.toThrow("Unsafe or missing settings path.");
});

it("skips a root:daemon cryptex PATH prefix before the trusted local fallback", async () => {
  const f = await fixture();
  const daemon = join(f.cwd, "run"), path = join(daemon, "cryptex", "bin");
  const local = join(f.cwd, ".local", "bin"), driver = join(local, "cua-driver");
  await mkdir(path, { recursive: true });
  await mkdir(local, { recursive: true });
  await writeFile(driver, "#!/bin/sh\nexit 41\n", { mode: 0o700 });
  let gid = 1;
  const stat = ((entry: string) => lstat(entry).then((value) => entry === daemon ? Object.assign(value, { uid: 0, gid, mode: 0o40775 }) : value)) as typeof lstat;
  const options = { platform: "darwin" as const, env: { PATH: path, HOME: f.cwd } };
  const trust = settingsPathTrust({ platform: "darwin", uid: process.getuid!(), gid: 20, groups: [20, 80] }, stat);
  const candidates = cuaDriverCandidates(undefined, options);
  expect(resolveCuaDriverCommand(undefined, options)).toBe(driver);
  await expect(trust.candidates(candidates)).resolves.toContain(driver);
  gid = 20;
  await expect(trust.candidates(candidates)).rejects.toThrow("Unsafe or missing settings path.");
  gid = 1;
  await writeFile(join(path, "cua-driver"), "#!/bin/sh\nexit 41\n", { mode: 0o700 });
  expect(resolveCuaDriverCommand(undefined, options)).toBe(join(path, "cua-driver"));
  await expect(trust.candidates(candidates)).rejects.toThrow("Unsafe or missing settings path.");
});

it("leaves unchanged MCP and prompt bindings alone, including after enabling and on Undo", async () => {
  const f = await fixture({ tools: { allowedTools: ["Read", "Agent"], mcpConfigPath: "mcp-link.json", mcpRequestContextServers: ["harbor"] },
    subagents: { enabled: true, definitions: [{ name: "researcher", description: "Research", promptPath: "prompt-link.md", mcpServers: ["harbor"] }] } });
  // The target may be unavailable after startup. Neither reading nor hashing
  // retained links is required to review unrelated changes or an exact Undo.
  await symlink("missing-mcp.json", join(f.cwd, "mcp-link.json"));
  await symlink("missing-prompt.md", join(f.cwd, "prompt-link.md"));
  const tools = await f.service.v2.read("tools");
  expect(tools.fields.find(({ id }) => id === "tools.mcpRequestContextServers")).toMatchObject({ unavailable: { code: "mcp-unavailable" } });
  await f.save(await f.edit([{ kind: "set", field: "subagents.enabled", value: false }]));
  expect(await f.edit([{ kind: "set", field: "subagents.enabled", value: true }])).toMatchObject({ kind: "ready", effects: expect.arrayContaining([{ code: "delegation-expanded" }]) });
  const undo = await f.review({ kind: "undo" });
  expect(undo).toMatchObject({ kind: "ready", effects: expect.arrayContaining([{ code: "delegation-expanded" }]) });
  await f.save(undo);
  expect(await readFile(f.configPath, "utf8")).toBe(f.bytes);
  const rejected = await f.edit([{ kind: "set", field: "tools.mcpRequestContextServers", value: ["grove"] }]);
  expect(rejected).toMatchObject({ kind: "blocked", issues: [{ code: "mcp-unavailable", field: "tools.mcpRequestContextServers" }] });
});

it("keeps other reads available when sandbox inspection fails", async () => {
  const f = await fixture({}, { policy: { sandboxBoundary: async () => { throw new Error("Fictional inspection failure"); } } });
  await expect(f.service.v2.read("sandbox")).rejects.toMatchObject({ code: "agent_settings_unavailable" });
  await expect(f.service.v2.read("tools")).resolves.toMatchObject({ group: "tools" });
  await f.save(await f.edit([{ kind: "set", field: "tools.disallowedTools", value: ["Bash", "Exec"] }]));
  const base = await f.service.read();
  const review = await f.service.preview({ version: 1, process: base.process, revision: base.revision, intent: { kind: "edit", edits: [{ kind: "set", field: "agent.name", value: "Atlas" }] } });
  expect(review).toMatchObject({ kind: "ready" });
});

it("names composed file/history and child lifetime, expiry and model effects", async () => {
  const f = await fixture({ subagents: { enabled: true }, tools: { allowedTools: ["Read", "Agent", "AgentManage"] } });
  await mkdir(join(f.cwd, "notes"));
  const review = await f.edit([
    { kind: "set", field: "tools.filesystem.readableRoots", value: ["notes"] },
    { kind: "set", field: "tools.conversationRead.enabled", value: true },
    { kind: "set", field: "subagents.instances.maxPerConversation", value: 9 },
    { kind: "set", field: "subagents.instances.idleTtlMs", value: 172_800_000 },
    { kind: "rows", field: "subagents.models", rows: [{ cells: { name: "quick", model } }] },
  ]);
  expect(review).toMatchObject({ kind: "ready", effects: expect.arrayContaining([
    { code: "file-access-expanded" }, { code: "history-access" }, { code: "child-lifetime-expanded" },
    { code: "child-expiry-changed" }, { code: "delegation-model-changed" },
  ]) });
});

it("names restored model routes and settings outside the editor in the inverse", async () => {
  const f = await fixture();
  const result = await evaluateSettingsInverse(f.config, { ...f.config, runtime: { model: "openai-codex:gpt-6.1-sol" }, memory: { mode: "lite", path: ".mono-agent/memory" } },
    { cwd: f.cwd, configPath: f.configPath, env: f.env });
  expect(result).toMatchObject({ kind: "reviewed", effects: [{ code: "model-route-restored" }, { code: "other-config-restored" }] });
});


it("does not distinguish malformed newly selected MCP bytes from an unsafe path", async () => {
  const f = await fixture();
  await writeFile(join(f.cwd, "broken.json"), "not JSON", { mode: 0o600 });
  const edit = (value: string) => f.edit([{ kind: "set", field: "tools.mcpConfigPath", value }]);
  const broken = await edit("broken.json");
  expect(broken).toMatchObject({ kind: "blocked", issues: [{ code: "unsafe-path" }] });
  expect(broken).toEqual(await edit("missing.json"));
});
