import { mkdirSync, writeFileSync } from "node:fs";
import { OpenAIApiAdapterError } from "@mono-agent/channel-openai-api";
import { WaitingTriggerInputs } from "../setup/settings-trigger-inputs.js";
import { loadedListener, loadedTelegramPollWatchdog, startChannel, type ChannelsControllerPort } from "../host/app-controller-channels.js";
import { createOpenAIApiChannelDriver, createWebhookChannelDriver } from "../channels/channels.js";
import { trustedTestScratch } from "./trusted-test-scratch.js";
import { nativeBrowserTarget, npmBrowserLayout } from "./npm-agent-browser-fixture.js";
import { probes } from "./settings-probe-recorder.js";
import * as net from "node:net";
import dns from "node:dns";
import dnsPromises from "node:dns/promises";
import { resolveConfiguredChannelPlugins } from "../channels/channel-plugins.js";
import { deliverWebNotification } from "@mono-agent/web";
import * as fences from "../setup/channel-credential-fence.js";
import { beginCredentialPublication, credentialFencePath, credentialPendingByChannel, hasCredentialFence, withCredentialPublication } from "../setup/channel-credential-fence.js";
import { settingsDurableEnvironment } from "../setup/settings-durable-environment.js";
import { chmod, link, lstat, mkdir, readFile, readdir, realpath, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { delimiter, dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { parseSettingsV2Preview, parseSettingsV2Snapshot, type SettingsV2Edit, type SettingsV2Group, type SettingsV2Intent, type SettingsV2Preview } from "@mono-agent/channel-operator";
import { resolveConfiguredProviders, resolveJsonMonoAgentConfig } from "@mono-agent/config";
import { readSettingsJson } from "@mono-agent/contracts";
import { validateMonoAgentFolder } from "../doctor/doctor.js";
import { webToolsSection } from "../doctor/web-tools.js";
import * as webControl from "../host/web-request-coordinator.js";
import { contextSection } from "../doctor/context.js";
import { ADAPTER_SEND_TOOL_NAMES } from "../tools/known-tools.js";
import { buildProviderModelCatalog } from "../providers/provider-model-catalog.js";
import { configuredRuntimeModels } from "../composition/runtime-routes.js";
import { effectiveSandboxBoundary } from "../service/sandbox/effective-sandbox.js";
import { createAgentSettingsService } from "../setup/agent-settings.js";
import { createCredentialSetupService } from "../setup/credential-setup.js";
import { createCapabilityActionsService } from "../setup/capability-actions.js";
import { attestChangedSettingsPaths, evaluateSettingsInverse, type SettingsPolicyInput } from "../setup/agent-settings-v2-policy.js";
import { cuaDriverCandidates, resolveCuaDriverCommand } from "../host/computer-use.js";
import { settingsPathTrust, UnsafeSettingsPath, type SettingsPathIdentity } from "../setup/settings-path-trust.js";
import { locateBundledAgentBrowser, type BundledAgentBrowser } from "../request-tools/bundled-agent-browser.js";
import { BUNDLED_AGENT_BROWSER_VERSION, type BundledAgentBrowserPin } from "../service/managed-runtime/agent-browser-placement.js";
import { launchdPathsFor } from "../service/launchd/launchd.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((cwd) => rm(cwd, { force: true, recursive: true })));
});
it("cannot bypass the probe guard through a promisified child process", async () => {
  const { execFile } = await import("node:child_process");
  expect(() => promisify(execFile)("/bin/ps", ["-p", String(process.pid), "-o", "lstart="])).toThrow(/actual host probe/);
  expect(probes.splice(0)).toEqual(["ps"]);
});
const model = "openai-codex:gpt-6.1-terra";
async function fixture(extra = {}, options: { retained?: boolean; desktop?: boolean; durable?: boolean; live?: Record<string, string>; startupShadow?: boolean; managed?: boolean;
  readTelegramPollWatchdog?: () => number | undefined; durableAssert?: () => void; policy?: Parameters<typeof createAgentSettingsService>[0]["policy"] } = {}) {
  const cwd = trustedTestScratch(".worklab-b2a-"); roots.push(cwd);
  const configPath = join(cwd, "mono-agent.config.json");
  const config = { runtime: { model }, context: { identityPath: "IDENTITY.md" }, tools: { allowedTools: ["Read", "LegacyShell"], disallowedTools: ["Bash"] }, ...extra };
  const bytes = `\r\n${JSON.stringify(config)}\r\n`;
  await writeFile(configPath, bytes, { mode: 0o600 });
  await writeFile(join(cwd, "IDENTITY.md"), "# Atlas\n", { mode: 0o600 });
  const loaded = resolveJsonMonoAgentConfig({ cwd, json: config });
  const catalog = buildProviderModelCatalog({ configuredRoutes: configuredRuntimeModels(loaded.runtime), providers: resolveConfiguredProviders(loaded).entries });
  let retained = options.retained ? [join(cwd, ".mono-agent", "process-jobs")] : [];
  const loadPeers = vi.fn(async () => ["grove", "harbor", "unrepresentable-source!", ...Array.from({ length: 140 }, (_, i) => `peer-${i}`)]);
  const env = { HOME: cwd, PATH: cwd, ...options.live };
  const dotenvPath = join(cwd, "channel-test.env");
  if (options.startupShadow) await writeFile(dotenvPath, "MONO_AGENT_TELEGRAM_BOT_TOKEN=fictional-stored-value\n", { mode: 0o600 });
  const shadow = options.startupShadow ? createCredentialSetupService({ cwd, configPath, env, dotenvPath }) : undefined;
  const durable = settingsDurableEnvironment({ cwd, env, dotenvPath });
  const readDurableEnvironment = vi.fn(async () => {
    const env = await durable();
    return { ...env, assertCurrent: () => { env.assertCurrent?.(); options.durableAssert?.(); } };
  });
  const readCredentialPending = vi.fn(() => credentialPendingByChannel(configPath));
  const loadProofKey = vi.fn(async () => { throw new Error("A fenced restart must not reach managed admission."); });
  const managedRestart: Parameters<typeof createAgentSettingsService>[0]["managedRestart"] = options.managed ? { sourceId: "atlas", worker: {
    target: { label: "fixture", paths: launchdPathsFor("fixture", cwd) }, loadProofKey,
    authority: { prepareHeld: vi.fn(async () => undefined), verify: async () => ({ supported: false }), accept: () => ({ kind: "refused", reason: "Fixture" }),
      processIdentity: () => ({ pid: process.pid, startedAt: new Date(performance.timeOrigin).toISOString() }), beginStop: vi.fn() },
    verifyBinding: async () => { throw new Error("Unexpected restart admission"); },
  } } : undefined;
  const service = createAgentSettingsService({ cwd, configPath, env, loaded, catalog, provenance: async () => "Fixture", routeInputsKnown: true,
    ...(options.durable ? { readCredentialPending, readDurableEnvironment } : {}),
    ...(options.readTelegramPollWatchdog === undefined ? {} : { readTelegramPollWatchdog: options.readTelegramPollWatchdog }),
    ...(shadow === undefined ? {} : { readCredentialShadow: shadow.readStartupShadow }),
    ...(managedRestart === undefined ? {} : { managedRestart }),
    log: vi.fn(), policy: { desktopHome: cwd, desktopSupported: options.desktop ?? false, getuid: () => process.getuid!(), peerIdentities: loadPeers,
      sandboxBoundary: async (config) => effectiveSandboxBoundary({ config, posture: { kind: "inactive", suppressSyntheticSandbox: false, retainedRoots: retained.length > 0, requiresPiNative: false, unsafeAllowUnprotectedState: false }, protectedRoots: retained, registeredRootCount: retained.length }),
      ...options.policy,
    } });
  const review = async (intent: SettingsV2Intent, groups?: readonly SettingsV2Group[]) => {
    const { version, process, revision } = await service.v2.read("delegation", { subagents: true });
    return parseSettingsV2Preview(await service.v2.preview({ version, process, revision, intent, ...(groups === undefined ? {} : { groups }) }, { subagents: true }));
  };
  const edit = (edits: readonly SettingsV2Edit[]) => review({ kind: "edit", basic: [], edits });
  const save = async (plan: SettingsV2Preview) => {
    if (plan.kind !== "ready") throw new Error(`Not ready: ${JSON.stringify(plan.issues)}`);
    return service.v2.save({ version: 2, process: plan.process, receipt: plan.receipt, confirmed: true }, { subagents: true });
  };
  return { service, review, edit, save, bytes, cwd, configPath, dotenvPath, config, env, loadPeers, loadProofKey, readCredentialPending, readDurableEnvironment, retain: () => { retained = [join(cwd, "retained")]; } };
}

it("combines the two generations of fields in one review; binds v2 receipts and reviews exact inverse effects", async () => {
  const f = await fixture();
  const group = parseSettingsV2Snapshot(await f.service.v2.read("tools"));
  expect(group.revision).toBe((await f.service.read()).revision);
  expect(group).toMatchObject({ callableTools: ["Read"], knownTools: expect.arrayContaining(["Bash", "Read"]) });
  expect(group.knownTools).not.toContain("LegacyShell");
  expect(group.knownTools).toEqual(expect.arrayContaining([...ADAPTER_SEND_TOOL_NAMES]));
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
  expect(inverse).toMatchObject({ kind: "ready", effects: [{ code: "sandbox-weakened" }, { code: "network-expanded" }], basicChanges: [{ field: "agent.name", before: { state: "value" }, after: { state: "unset" } }] });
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
  const f = await fixture({ subagents: { definitions: { version: 2 as const, profiles: [
      { name: "researcher", prompt: "Fictional hidden prior instructions.", description: "Research helper", timeoutMs: 12000 },
    ] } } });
  const snapshot = await f.service.v2.read("delegation", { subagents: true });
  const field = snapshot.fields.find(({ id }) => id === "subagents.profiles")!;
  expect(JSON.stringify(snapshot)).not.toContain("hidden prior instructions");
  const handle = (field.saved.state === "value" ? field.saved.value : []) as readonly { handle: string }[];
  const edit = { kind: "rows", field: "subagents.profiles", rows: [{ handle: handle[0]!.handle, cells: { prompt: "Fictional replacement\nwith two lines." } }] } as const;
  const plan = await f.edit([edit]);
  expect(plan.issues).toEqual([]);
  expect(plan.kind).toBe("ready");
  expect(JSON.stringify(plan)).not.toContain("Fictional replacement");
  expect(plan.changes[0]?.after).toMatchObject({ value: [{ cells: { prompt: { digest: expect.stringMatching(/^[a-f0-9]{12}$/u), bytes: Buffer.byteLength("Fictional replacement\nwith two lines.") } } }] });
  await f.save(plan);
  expect(JSON.parse(await readFile(f.configPath, "utf8")).subagents.definitions.profiles).toEqual([
    { name: "researcher", description: "Research helper", prompt: "Fictional replacement\nwith two lines.", timeoutMs: 12000 }]);
  expect(await f.edit([edit])).toMatchObject({ kind: "blocked", issues: [{ code: "unknown-row", field: "subagents.profiles" }] });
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
  const snapshot = parseSettingsV2Snapshot(await f.service.v2.read("delegation", { subagents: true }));
  expect(snapshot.peers).toHaveLength(128);
  expect(snapshot.peers).not.toContain("offline-source");
  expect(snapshot.peers).not.toContain("unrepresentable-source!");
  const review = await f.edit([{ kind: "rows", field: "peers", rows: [{ cells: { alias: "grove", sourceId: "offline-source" } }] }]);
  expect(review).toMatchObject({ kind: "ready", effects: [{ code: "peer-audience" }, { code: "peer-alias-retained" }] });
  await f.save(review);
  expect(JSON.parse(await readFile(f.configPath, "utf8")).peers).toEqual({ grove: { sourceId: "offline-source" } });
});

it("retains oversized collections and raw model row spelling without treating profile order as editable", async () => {
  const old = [{ name: "first", harness: "native", model: "openai-codex:gpt-6.1-sol" }, { name: "quick", harness: "native", model }];
  const f = await fixture({ subagents: { definitions: { version: 2, profiles: [] }, models: old }, tools: { allowedTools: Array.from({ length: 33 }, (_, i) => `Retained${i}`) } });
  const snapshot = await f.service.v2.read("delegation", { subagents: true });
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
    subagents: { enabled: true, definitions: { version: 2 as const, profiles: [
      { name: "researcher", prompt: "Fictional instructions", description: "Research helper", access: "auto",
        native: { allowedTools: ["Read", "Bash"], disallowedTools: ["Write"] } },
    ] } } });
  const effects = [{ code: "delegation-expanded" }];
  const rows = async (allowedTools: string[]) => {
    const group = await f.service.v2.read("delegation", { subagents: true });
    const current = group.fields.find(({ id }) => id === "subagents.profiles")!.saved;
    if (current.state !== "value" || !Array.isArray(current.value)) throw new Error("Missing profiles.");
    return f.edit([{ kind: "rows", field: "subagents.profiles", rows: [{ handle: (current.value[0] as { handle: string }).handle, cells: { "native.allowedTools": allowedTools } }] }]);
  };
  expect(await f.edit([{ kind: "set", field: "subagents.inline.enabled", value: true }])).toMatchObject({ kind: "ready", effects: [] });
  expect(await rows(["Read", "Bash", "Exec", "Write"])).toMatchObject({ kind: "ready", effects: [] });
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

it("skips only a canonical root:daemon cryptex prefix before the trusted local fallback", async () => {
  const f = await fixture();
  const daemon = "/private/var/run";
  const prefix = `${daemon}/com.apple.security.cryptexd`;
  const path = `${prefix}/codex.system/bootstrap/usr/bin`;
  const other = join(f.cwd, "group-bin");
  const local = join(f.cwd, ".local", "bin"), driver = join(local, "cua-driver");
  await mkdir(other);
  await mkdir(local, { recursive: true });
  await writeFile(driver, "#!/bin/sh\nexit 41\n", { mode: 0o700 });
  // Model only the fixed OS directory chain; the actual fallback is a real
  // executable file, and the fixture never touches the host's cryptex.
  const systemDirectories = new Set(["/private", "/private/var", daemon, prefix, `${prefix}/codex.system`, `${prefix}/codex.system/bootstrap`, `${prefix}/codex.system/bootstrap/usr`, path]);
  let gid = 1;
  const stat = (async (entry: string) => {
    if (systemDirectories.has(entry) || entry === other) return Object.assign(await lstat(other), {
      uid: 0, gid, mode: entry === daemon || entry === other ? 0o40775 : 0o40755,
    });
    if (entry === `${path}/cua-driver`) throw Object.assign(new Error("Missing fixture driver."), { code: "ENOENT" });
    return lstat(entry);
  }) as typeof lstat;
  const canonicalize = ((entry: string) => systemDirectories.has(entry) ? Promise.resolve(entry) : realpath(entry)) as typeof realpath;
  const options = { platform: "darwin" as const, env: { PATH: path, HOME: f.cwd } };
  const trust = settingsPathTrust({ platform: "darwin", uid: process.getuid!(), gid: 20, groups: [20, 80] }, stat, undefined, canonicalize);
  expect(resolveCuaDriverCommand(undefined, { ...options, executable: (candidate) => candidate === driver })).toBe(driver);
  await expect(trust.candidates(cuaDriverCandidates(undefined, options))).resolves.toContain(driver);
  await expect(trust.candidates(cuaDriverCandidates(undefined, { ...options, env: { ...options.env, PATH: other } }))).rejects.toThrow("Unsafe or missing settings path.");
  gid = 20;
  await expect(trust.candidates(cuaDriverCandidates(undefined, options))).rejects.toThrow("Unsafe or missing settings path.");
});

it("rechecks a skipped candidate that becomes executable during the attestation", async () => {
  const f = await fixture();
  const early = join(f.cwd, "early");
  const late = join(f.cwd, "late");
  const earlier = join(early, "cua-driver"), selected = join(late, "cua-driver");
  await mkdir(early); await mkdir(late);
  const executable = "#!/bin/sh\nexit 41\n";
  await writeFile(selected, executable, { mode: 0o700 });
  let created = false;
  const stat = (async (entry: string) => {
    if (entry === selected && !created) { created = true; await writeFile(earlier, executable, { mode: 0o700 }); }
    return lstat(entry);
  }) as typeof lstat;
  const choices = [{ path: earlier, directory: early }, { path: selected, directory: late }];
  await expect(settingsPathTrust({}, stat).candidates(choices)).rejects.toThrow("Unsafe or missing settings path.");
  expect(created).toBe(true);
});

it("refuses Save and exact Undo when an earlier executable supersedes the reviewed driver", async () => {
  const f = await fixture({ tools: { computerUse: { backend: "cua-driver" } } }, { desktop: true });
  const early = join(f.cwd, "early"), late = join(f.cwd, "late");
  await mkdir(early); await mkdir(late);
  f.env.PATH = [early, late].join(delimiter);
  await writeFile(join(late, "cua-driver"), "#!/bin/sh\nexit 41\n", { mode: 0o700 });
  await f.save(await f.edit([{ kind: "unset", field: "tools.computerUse.backend" }]));
  const enable = await f.edit([{ kind: "set", field: "tools.computerUse.backend", value: "cua-driver" }]);
  const undo = await f.review({ kind: "undo" });
  expect(enable).toMatchObject({ kind: "ready" });
  expect(undo).toMatchObject({ kind: "ready" });
  const exact = await readFile(f.configPath, "utf8");
  await writeFile(join(early, "cua-driver"), "#!/bin/sh\nexit 42\n", { mode: 0o700 });
  await expect(f.save(enable)).rejects.toMatchObject({ code: "agent_settings_conflict" });
  await expect(f.save(undo)).rejects.toMatchObject({ code: "agent_settings_conflict" });
  expect(await readFile(f.configPath, "utf8")).toBe(exact);
});

it("leaves unchanged MCP and prompt bindings alone, including after enabling and on Undo", async () => {
  const f = await fixture({ tools: { allowedTools: ["Read", "Agent"], mcpConfigPath: "mcp-link.json", mcpRequestContextServers: ["harbor"] },
    subagents: { enabled: true, definitions: { version: 2 as const, profiles: [
      { name: "researcher", description: "Research", promptPath: "prompt-link.md", native: { mcpServers: ["harbor"] } },
    ] } } });
  // The target may be unavailable after startup. Neither reading nor hashing
  // retained links is required to review unrelated changes or an exact Undo.
  await symlink("missing-mcp.json", join(f.cwd, "mcp-link.json"));
  await symlink("missing-prompt.md", join(f.cwd, "prompt-link.md"));
  const tools = await f.service.v2.read("tools");
  expect(tools.fields.find(({ id }) => id === "tools.mcpRequestContextServers")).toMatchObject({ unavailable: { code: "mcp-unavailable" } });
  await f.save(await f.edit([{ kind: "set", field: "subagents.enabled", value: false }]));
  expect(await f.edit([{ kind: "set", field: "subagents.enabled", value: true }])).toMatchObject({ kind: "blocked", issues: [{ code: "mcp-unavailable", field: "subagents.profiles" }] });
  const undo = await f.review({ kind: "undo" });
  expect(undo).toMatchObject({ kind: "ready", effects: expect.arrayContaining([{ code: "delegation-expanded" }, { code: "mcp-exposure" }]) });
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
  const f = await fixture({ subagents: { enabled: true, definitions: { version: 2, profiles: [] } }, tools: { allowedTools: ["Read", "Agent", "AgentManage"] } });
  await mkdir(join(f.cwd, "notes"));
  const review = await f.edit([
    { kind: "set", field: "tools.filesystem.readableRoots", value: ["notes"] },
    { kind: "set", field: "tools.conversationRead.enabled", value: true },
    { kind: "set", field: "subagents.instances.maxPerConversation", value: 9 },
    { kind: "set", field: "subagents.instances.idleTtlMs", value: 172_800_000 },
    { kind: "rows", field: "subagents.models", rows: [{ cells: { name: "quick", harness: "native", model } }] },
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


it("exposes declared profile MCP servers when delegation becomes callable, without reading the retained file", async () => {
  const f = await fixture({ tools: { mcpConfigPath: "never-opened.json", allowedTools: ["Read", "Agent"] },
    subagents: { enabled: false, definitions: { version: 2 as const, profiles: [
      { name: "researcher", prompt: "Fictional instructions", description: "Research helper", native: { mcpServers: ["harbor"] } },
    ] } } },
    { policy: { loadedMcp: () => [{ name: "harbor", transport: "stdio", continuation: true }] } });
  expect(await f.edit([{ kind: "set", field: "subagents.enabled", value: true }])).toMatchObject({ kind: "ready", effects: [{ code: "delegation-expanded" }, { code: "mcp-exposure" }] });
});

it.each(["unavailable", "collision", "valid"] as const)("checks a new desktop reservation against the complete retained MCP binding (%s)", async (state) => {
  const roster = state === "unavailable" ? undefined : [
    ...Array.from({ length: 32 }, (_, i) => ({ name: `server-${i}`, transport: "stdio" as const, continuation: true })),
    ...(state === "collision" ? [{ name: "computer-use", transport: "stdio" as const, continuation: true }] : []),
  ];
  const f = await fixture({ tools: { mcpConfigPath: "not-reopened.json" } }, { desktop: true, policy: { loadedMcp: () => roster } });
  await writeFile(join(f.cwd, "cua-driver"), "#!/bin/sh\nexit 41\n", { mode: 0o700 });
  const read = await f.service.v2.read("tools");
  expect(read.mcpServers.some(({ name }) => name === "computer-use")).toBe(false);
  const review = await f.edit([{ kind: "set", field: "tools.computerUse.backend", value: "cua-driver" }]);
  if (state === "valid") expect(review).toMatchObject({ kind: "ready", effects: [{ code: "desktop-enabled" }] });
  else expect(review).toMatchObject({ kind: "blocked", issues: [{ code: "mcp-unavailable", field: "tools.computerUse.backend" }] });
  await f.save(await f.edit([{ kind: "set", field: "tools.disallowedTools", value: ["Exec"] }]));
  expect(await f.review({ kind: "undo" })).toMatchObject({ kind: "ready" });
});

it("marks unverified Windows paths unavailable without hiding other settings", async () => {
  const f = await fixture({}, { policy: { account: { platform: "win32" } } });
  const { fields } = parseSettingsV2Snapshot(await f.service.v2.read("tools"));
  for (const id of ["tools.computerUse.backend", "tools.mcpConfigPath", "tools.filesystem.readableRoots"]) {
    expect(fields.find((field) => field.id === id)).toMatchObject({ unavailable: { code: "path-platform-unsupported" } });
  }
  expect((await f.service.v2.read("delegation", { subagents: true })).fields).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "subagents.profiles", promptPathUnavailable: "path-platform-unsupported" })]));
  expect(await f.edit([{ kind: "set", field: "tools.mcpConfigPath", value: "mcp.json" }])).toMatchObject({ kind: "blocked", issues: [{ code: "path-platform-unsupported", field: "tools.mcpConfigPath" }] });
  expect(await f.edit([{ kind: "rows", field: "subagents.profiles", rows: [{ cells: { name: "helper", description: "Fictional helper", promptPath: "prompt.md" } }] }]))
    .toMatchObject({ kind: "blocked", issues: [{ code: "path-platform-unsupported", field: "subagents.profiles" }] });
  expect(await f.edit([{ kind: "set", field: "tools.disallowedTools", value: ["Exec"] }])).toMatchObject({ kind: "ready" });
});

it("distinguishes empty overrides from inline default widening, persistent AskParent and the runtime retry default", async () => {
  const f = await fixture({ tools: { allowedTools: ["Read", "Agent", "AgentManage"] },
    subagents: { enabled: true, inline: { allowedTools: ["Read"] }, definitions: { version: 2 as const, profiles: [
      { name: "researcher", prompt: "Fictional instructions", description: "Research helper", native: { allowedTools: ["Read"], disallowedTools: ["AskParent"] } },
    ] } } });
  const fields = (await f.service.v2.read("delegation", { subagents: true })).fields;
  const list = fields.find(({ id }) => id === "subagents.profiles")?.saved;
  if (list?.state !== "value") throw new Error("Missing fixture profile.");
  const handle = (list.value as readonly { handle: string }[])[0]!.handle;
  const row = (cells: Record<string, readonly string[]>) => f.edit([{ kind: "rows", field: "subagents.profiles", rows: [{ handle, cells }] }]);
  expect(await row({ "native.allowedTools": [] })).toMatchObject({ kind: "ready", effects: [] });
  expect(await row({ "native.disallowedTools": [] })).toMatchObject({ kind: "ready", effects: [{ code: "delegation-expanded" }] });
  expect(await f.edit([{ kind: "set", field: "subagents.inline.allowedTools", value: [] }])).toMatchObject({ kind: "ready", effects: [{ code: "delegation-expanded" }] });
  expect(await f.edit([{ kind: "set", field: "subagents.providerRetryBudgetMs", value: 130_000 }])).toMatchObject({ kind: "ready", effects: [{ code: "delegation-model-changed" }] });
  expect(await f.edit([{ kind: "set", field: "subagents.providerRetryBudgetMs", value: 110_000 }])).toMatchObject({ kind: "ready", effects: [] });
});

it("does not resurrect a desktop backend when a review also edits its command", async () => {
  const f = await fixture({ tools: { computerUse: { backend: "cua-driver", command: "fictional-old" } } }, { desktop: true });
  const off = { kind: "unset", field: "tools.computerUse.backend" } as const;
  const command = { kind: "set", field: "tools.computerUse.command", value: "fictional-new" } as const;
  for (const edits of [[off, command], [command, off]]) {
    expect(await f.edit(edits)).toMatchObject({ kind: "blocked", issues: [{ code: "inapplicable", field: "tools.computerUse.command" }] });
  }
  const remove = await f.edit([off, { kind: "unset", field: "tools.computerUse.command" }]);
  expect(remove).toMatchObject({ kind: "ready" });
  await f.save(remove);
  expect(JSON.parse(await readFile(f.configPath, "utf8")).tools?.computerUse).toBeUndefined();
});

it("uses attested prompt bytes in the context scan and does not reopen a retained prompt", async () => {
  const f = await fixture({ subagents: { definitions: { version: 2 as const, profiles: [
      { name: "helper", description: "Fictional helper", promptPath: "gone.md" },
    ] } } });
  const resolved = resolveJsonMonoAgentConfig({ cwd: f.cwd, json: f.config });
  const path = join(f.cwd, "gone.md");
  await writeFile(path, "Fictional instructions", { mode: 0o600 });
  await rm(path);
  const attested = new Map([[path, { bytes: Buffer.from("Fictional attested instructions") }]]);
  const retained = { prompts: new Set([path]) };
  expect((await contextSection(resolved, f.cwd, { attestedSettingsFiles: attested })).details.join(" ")).not.toContain("Could not check");
  expect((await contextSection(resolved, f.cwd, { retainedSettingsBindings: retained })).details.join(" ")).not.toContain("Could not check");
  expect((await contextSection(resolved, f.cwd)).details.join(" ")).toContain("Could not check");
});


it("uses one attested byte sample when a changed MCP file is also the profile prompt", async () => {
  const f = await fixture();
  const path = join(f.cwd, "shared.json"), bytes = Buffer.from('{"mcpServers":{"harbor":{"command":"fictional-driver"}}}');
  await writeFile(path, bytes, { mode: 0o600 });
  const after = { ...f.config, tools: { mcpConfigPath: "shared.json" }, subagents: { definitions: { version: 2 as const, profiles: [
      { name: "helper", description: "Fictional helper", promptPath: "shared.json" },
    ] } } };
  const proof = await attestChangedSettingsPaths(resolveJsonMonoAgentConfig({ cwd: f.cwd, json: f.config }), resolveJsonMonoAgentConfig({ cwd: f.cwd, json: after }), f.config, after, { cwd: f.cwd, configPath: f.configPath, env: f.env });
  expect(proof.evidence).toHaveLength(1);
  expect(proof.files.get(path)?.bytes).toEqual(bytes);
  expect(proof.servers).toMatchObject([{ name: "harbor" }]);
});

it("counts registered ProcessJobs roots, not all fencing paths", async () => {
  const f = await fixture();
  const config = resolveJsonMonoAgentConfig({ cwd: f.cwd, json: f.config });
  const posture = { kind: "inactive" as const, suppressSyntheticSandbox: false, retainedRoots: true, requiresPiNative: false, unsafeAllowUnprotectedState: false };
  const input = { config, posture, protectedRoots: [join(f.cwd, "jobs"), join(f.cwd, "registry"), join(f.cwd, "lock")], registeredRootCount: 1 };
  expect(effectiveSandboxBoundary(input).retainedRootCount).toBe(1);
  expect(effectiveSandboxBoundary({ ...input, startupProtectionRequired: true }).retainedRootCount).toBe(0);
  expect(effectiveSandboxBoundary({ ...input, posture: { ...posture, kind: "unavailable" } } as Parameters<typeof effectiveSandboxBoundary>[0]).retainedRootCount).toBe(0);
});


it("memoizes a compatible legacy Undo probe by the current and exact backup digest", async () => {
  const f = await fixture();
  const before = await f.service.read();
  const plan = await f.service.preview({ version: 1, process: before.process, revision: before.revision, intent: { kind: "edit", edits: [{ kind: "set", field: "agent.name", value: "Grove" }] } });
  if (plan.kind !== "ready") throw new Error("Expected a reviewed legacy edit.");
  await f.service.save({ version: 1, process: plan.process, receipt: plan.receipt, confirmed: true });
  const provenance = vi.fn(async () => "Fixture");
  const actions = createCapabilityActionsService({ cwd: f.cwd, configPath: f.configPath, env: f.env }, { runtimeProvenanceDetail: provenance });
  const undo = async () => (await actions.read()).actions.find(({ id }) => id === "config-undo")?.reason;
  expect(await undo()).toBe("eligible");
  const calls = provenance.mock.calls.length;
  expect(calls).toBeGreaterThan(0);
  expect(await undo()).toBe("eligible");
  expect(provenance).toHaveBeenCalledTimes(calls);
  const path = `${f.configPath}.bak`;
  const saved = await readFile(path, "utf8");
  await writeFile(path, saved + "\n");
  expect(await undo()).toBe("eligible");
  expect(provenance.mock.calls.length).toBeGreaterThan(calls);
});


it("refuses the same malformed MCP document shape as the runtime file loader", async () => {
  const f = await fixture();
  await writeFile(join(f.cwd, "array-mcp.json"), '{"mcpServers":[{"command":"fictional-driver"}]}', { mode: 0o600 });
  const edit = (value: string) => f.edit([{ kind: "set", field: "tools.mcpConfigPath", value }]);
  expect(await edit("array-mcp.json")).toEqual(await edit("missing-mcp.json"));
  expect(await edit("array-mcp.json")).toMatchObject({ kind: "blocked", issues: [{ code: "unsafe-path" }] });
  const path = join(f.cwd, "array-mcp.json");
  const bytes = await readFile(path);
  await writeFile(f.configPath, JSON.stringify({ ...f.config, tools: { mcpConfigPath: "array-mcp.json" } }));
  const report = await validateMonoAgentFolder({ cwd: f.cwd, configPath: f.configPath, env: f.env, liveness: false, subprocessProbes: false,
    allowFilesystemWrites: false, builtInChannelsOnly: true, attestedSettingsFiles: new Map([[path, { bytes }]]) });
  expect(report.sections.find(({ id }) => id === "mcp")).toMatchObject({ status: "error" });
});

it("reports saved sandbox mode, network and fallback separately from the loaded boundary", async () => {
  const f = await fixture({ sandbox: { mode: "native", network: { mode: "none" } } }, {
    policy: { loadedSandbox: () => ({ configured: true, configuredMode: "native", effective: "native", engine: "srt", engineAvailable: true, fallback: "fail-closed", fallbackActive: false, unsafeAllowHostProcess: false }) },
  });
  await f.save(await f.edit([{ kind: "set", field: "sandbox.fallback", value: "unsafe-host-process" }]));
  expect((await f.service.v2.read("sandbox")).sandbox).toMatchObject({ configured: "native", effective: "native", fallback: "unsafe-host-process" });
  await f.save(await f.edit([{ kind: "set", field: "sandbox.mode", value: "off" }]));
  expect(parseSettingsV2Snapshot(await f.service.v2.read("sandbox")).sandbox).toMatchObject({ configured: "off", loadedMode: "native", effective: "native", network: "none", fallback: "unsafe-host-process" });
});

it("reviews a profile changing from authored effort back to inherited effort", async () => {
  const f = await fixture({ tools: { allowedTools: ["Agent"] }, subagents: { enabled: true, definitions: { version: 2 as const, profiles: [
      { name: "helper", description: "Fictional helper", prompt: "Fictional instructions", effort: "low" },
    ] } } });
  const group = await f.service.v2.read("delegation", { subagents: true });
  const saved = group.fields.find(({ id }) => id === "subagents.profiles")?.saved;
  if (saved?.state !== "value" || !Array.isArray(saved.value)) throw new Error("Missing fixture profile.");
  const handle = (saved.value[0] as { handle: string }).handle;
  expect(await f.edit([{ kind: "rows", field: "subagents.profiles", rows: [{ handle, cells: { effort: null } }] }])).toMatchObject({ kind: "ready", effects: [{ code: "delegation-model-changed" }] });
});

async function providerRows(f: Awaited<ReturnType<typeof fixture>>) {
  const snapshot = parseSettingsV2Snapshot(await f.service.v2.read("providers"));
  const saved = snapshot.fields.find(({ id }) => id === "providers")!.saved;
  if (saved.state !== "value" || !Array.isArray(saved.value)) throw new Error("Expected fictional provider definitions");
  return saved.value as readonly import("@mono-agent/channel-operator").SettingsV2Row[];
}
const providerEdit = (rows: readonly import("@mono-agent/channel-operator").SettingsV2RowEdit[]): SettingsV2Edit => ({ field: "providers", kind: "rows", rows });
const atlasProvider = { type: "openai_compat", baseUrl: "http://127.0.0.1:8000/v1" };

it("reviews both web orders, preserves the SearXNG alias until its explicit replacement, and recomputes inverse effects", async () => {
  const original = { search: { backend: "searxng,parallel", endpoint: "http://127.0.0.1:8888" }, fetch: { provider: "local" } };
  const f = await fixture({ tools: { web: original } });
  const group = parseSettingsV2Snapshot(await f.service.v2.read("web"));
  expect(group.fields).toEqual(expect.arrayContaining([{ id: "tools.web.search.searxng.endpoint", saved: { state: "value", value: original.search.endpoint } }]));
  const plan = await f.edit([
    { kind: "set", field: "tools.web.search.backend", value: ["parallel", "searxng"] },
    { kind: "set", field: "tools.web.fetch.provider", value: ["parallel", "local"] },
    { kind: "set", field: "tools.web.coordination", value: "host" },
  ]);
  expect(plan).toMatchObject({ kind: "ready", effects: [{ code: "search-audience", order: ["parallel", "searxng"] }, { code: "fetch-audience", order: ["parallel", "local"] }, { code: "host-web-coordination" }] });
  await f.save(plan);
  expect(JSON.parse(await readFile(f.configPath, "utf8")).tools.web.search).toMatchObject({ endpoint: original.search.endpoint });
  const inverse = await f.review({ kind: "undo" });
  expect(inverse).toMatchObject({ kind: "ready", effects: [{ code: "search-audience", order: ["searxng", "parallel"] }, { code: "fetch-audience", order: ["local"] }, { code: "host-web-coordination" }] });
  await f.save(inverse);
  expect(await readFile(f.configPath, "utf8")).toBe(f.bytes);
  const replacement = await f.edit([{ kind: "set", field: "tools.web.search.searxng.endpoint", value: "http://127.0.0.1:9999" }]);
  await f.save(replacement);
  expect(JSON.parse(await readFile(f.configPath, "utf8")).tools.web.search).toEqual({ backend: original.search.backend, searxng: { endpoint: "http://127.0.0.1:9999" } });
});

it("attests browser commands without running them, fences command drift, and requires local rendering", async () => {
  const f = await fixture({ tools: { web: { fetch: { provider: "local" } } } });
  const command = join(f.cwd, "agent-browser");
  const sentinel = join(f.cwd, "browser-started");
  const script = `#!/bin/sh\nprintf ran > '${sentinel.replaceAll("'", "'\\''")}'\n`;
  await writeFile(command, `${script}exit 99\n`, { mode: 0o700 });
  const render = { kind: "set", field: "tools.web.fetch.render", value: "auto" } as const;
  const plan = await f.edit([render]);
  expect(plan).toMatchObject({ kind: "ready", effects: [{ code: "browser-rendering" }], restartUnavailable: "browser-binding-changed" });
  expect(await f.edit([render, { kind: "set", field: "tools.web.fetch.provider", value: ["parallel"] }])).toMatchObject({ kind: "blocked" });
  for (const invalid of ["./agent-browser", "agent-browser --arg", "missing-browser"]) {
    expect(await f.edit([{ kind: "set", field: "tools.web.fetch.browserCommand", value: invalid }])).toMatchObject({ kind: "blocked", issues: [{ code: "unsafe-path" }] });
  }
  await writeFile(command, `${script}exit 97\n`);
  await expect(f.save(plan)).rejects.toMatchObject({ code: "agent_settings_conflict" });
  await f.save(await f.edit([render]));
  expect(await f.review({ kind: "undo" })).toMatchObject({ kind: "ready", effects: [{ code: "browser-rendering-disabled" }] });
  await expect(lstat(sentinel)).rejects.toMatchObject({ code: "ENOENT" });
});

async function npmBrowserSettings() {
  const root = trustedTestScratch("settings-npm-browser-"); roots.push(root);
  const sentinel = join(root, "browser-started");
  const started = `printf ran >> '${sentinel}'`;
  const layout = await npmBrowserLayout(root, `${started}\nexit 99`);
  const earlier = join(root, "earlier"), fallback = join(root, "fallback");
  await mkdir(earlier, { mode: 0o755 });
  await mkdir(fallback, { mode: 0o755 });
  await writeFile(join(fallback, "agent-browser"), `#!/bin/sh\n${started}\n`, { mode: 0o755 });
  const f = await fixture({ tools: { web: { fetch: { provider: "local" } } } }, { live: { PATH: [earlier, layout.bin, fallback].join(delimiter) } });
  return { f, root, sentinel, layout, earlier, render: { kind: "set", field: "tools.web.fetch.render", value: "auto" } as const,
    pin: (value: string) => ({ kind: "set", field: "tools.web.fetch.browserCommand", value }) as const };
}

it.skipIf(nativeBrowserTarget() === undefined)("accepts a proven global npm agent-browser for rendering, unpinned or pinned, without running it", async () => {
  const { f, sentinel, layout, render, pin } = await npmBrowserSettings();
  const plan = await f.edit([render]);
  expect(plan).toMatchObject({ kind: "ready", effects: [{ code: "browser-rendering" }], restartUnavailable: "browser-binding-changed" });
  await f.save(plan);
  expect(await f.edit([pin(layout.native)])).toMatchObject({ kind: "ready" });
  // The nested platform copy is not the package executable npm links.
  expect(await f.edit([pin(layout.platformCopy)])).toMatchObject({ kind: "blocked", issues: [{ code: "unsafe-path" }] });
  await f.save(await f.edit([pin(layout.entry)]));
  expect(JSON.parse(await readFile(f.configPath, "utf8")).tools.web.fetch).toMatchObject({ render: "auto", browserCommand: layout.entry });
  await expect(lstat(sentinel)).rejects.toMatchObject({ code: "ENOENT" });
});

it.skipIf(nativeBrowserTarget() === undefined)("fences npm browser drift and refuses an unsafe, dangling or non-executable first entry before a later executable", async () => {
  const { f, root, sentinel, layout, earlier, render } = await npmBrowserSettings();
  const blocked = { kind: "blocked", issues: [{ code: "unsafe-path" }] };
  const shadow = join(earlier, "agent-browser");
  let plan = await f.edit([render]);
  expect(plan).toMatchObject({ kind: "ready" });
  await writeFile(shadow, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await expect(f.save(plan)).rejects.toMatchObject({ code: "agent_settings_conflict" });
  await unlink(shadow);
  plan = await f.edit([render]);
  await link(layout.native, join(root, "extra"));
  await expect(f.save(plan)).rejects.toMatchObject({ code: "agent_settings_conflict" });
  expect(await f.edit([render])).toMatchObject(blocked);
  await unlink(join(root, "extra"));
  plan = await f.edit([render]);
  // An independent copy leaves a valid single-link executable, but not the
  // binding this preview attested.
  await unlink(layout.platformCopy);
  await writeFile(layout.platformCopy, await readFile(layout.native), { mode: 0o755 });
  await expect(f.save(plan)).rejects.toMatchObject({ code: "agent_settings_conflict" });
  expect(await f.edit([render])).toMatchObject({ kind: "ready" });
  await symlink(join(root, "missing-browser"), shadow);
  expect(await f.edit([render])).toMatchObject(blocked);
  await unlink(shadow);
  await writeFile(shadow, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
  expect(await f.edit([render])).toMatchObject(blocked);
  await expect(lstat(sentinel)).rejects.toMatchObject({ code: "ENOENT" });
});

it("selects the browser command's first present PATH entry, never a later executable", async () => {
  const root = trustedTestScratch("settings-browser-path-"); roots.push(root);
  const earlier = join(root, "earlier"), later = join(root, "later"), shadow = join(earlier, "agent-browser");
  await mkdir(earlier, { mode: 0o755 });
  await mkdir(later, { mode: 0o755 });
  await writeFile(join(later, "agent-browser"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const f = await fixture({ tools: { web: { fetch: { provider: "local" } } } }, { live: { PATH: [earlier, later].join(delimiter) } });
  const render = { kind: "set", field: "tools.web.fetch.render", value: "auto" } as const;
  expect(await f.edit([render])).toMatchObject({ kind: "ready" });
  await symlink(join(root, "missing-browser"), shadow);
  expect(await f.edit([render])).toMatchObject({ kind: "blocked", issues: [{ code: "unsafe-path" }] });
  await unlink(shadow);
  await writeFile(shadow, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
  expect(await f.edit([render])).toMatchObject({ kind: "blocked", issues: [{ code: "unsafe-path" }] });
  await rm(shadow);
  await mkdir(shadow, { mode: 0o755 });
  expect(await f.edit([render])).toMatchObject({ kind: "blocked", issues: [{ code: "unsafe-path" }] });
});

it("keeps an unset browser command distinct from an explicit agent-browser across review, removal and unrelated saves", async () => {
  const root = trustedTestScratch("settings-browser-provenance-"); roots.push(root);
  const bin = join(root, "bin"), sentinel = join(root, "browser-started");
  await mkdir(bin, { mode: 0o755 });
  await writeFile(join(bin, "agent-browser"), `#!/bin/sh\nprintf ran > '${sentinel}'\nexit 99\n`, { mode: 0o755 });
  const f = await fixture({ tools: { web: { fetch: { provider: "local", render: "auto" } } } }, { live: { PATH: bin } });
  const savedFetch = async () => JSON.parse(await readFile(f.configPath, "utf8")).tools.web.fetch;
  const pin = { kind: "set", field: "tools.web.fetch.browserCommand", value: "agent-browser" } as const;
  const budget = (value: number) => ({ kind: "set", field: "tools.web.search.maxRequestsPerRun", value }) as const;
  const binding = { kind: "ready", effects: [{ code: "browser-rendering" }], restartUnavailable: "browser-binding-changed" };
  // An unrelated save never authors the command.
  await f.save(await f.edit([budget(3)]));
  expect(await savedFetch()).toEqual({ provider: "local", render: "auto" });
  // Pinning the bare name changes the binding even though it names the same PATH entry today.
  const pinned = await f.edit([pin]);
  expect(pinned).toMatchObject(binding);
  await f.save(pinned);
  expect(await savedFetch()).toEqual({ provider: "local", render: "auto", browserCommand: "agent-browser" });
  await f.save(await f.edit([budget(2)]));
  expect(await savedFetch()).toEqual({ provider: "local", render: "auto", browserCommand: "agent-browser" });
  // Removal deletes the key rather than writing a blank or default value.
  const removed = await f.edit([{ kind: "unset", field: "tools.web.fetch.browserCommand" }]);
  expect(removed).toMatchObject(binding);
  await f.save(removed);
  expect(await savedFetch()).toEqual({ provider: "local", render: "auto" });
  await expect(lstat(sentinel)).rejects.toMatchObject({ code: "ENOENT" });
  // A blank authored command is never presented as unset.
  const blank = await fixture({ tools: { web: { fetch: { provider: "local", browserCommand: "" } } } });
  expect(parseSettingsV2Snapshot(await blank.service.v2.read("web")).fields.find(({ id }) => id === "tools.web.fetch.browserCommand"))
    .toMatchObject({ saved: { state: "invalid" } });
});

it("refuses browser command parent segments and a service PATH over 128 entries, as runtime selection does", async () => {
  const root = trustedTestScratch("settings-browser-spelling-"); roots.push(root);
  const bin = join(root, "bin");
  await mkdir(join(root, "sub", "child"), { recursive: true, mode: 0o755 });
  await symlink(join(root, "sub", "child"), join(root, "alias"));
  await mkdir(bin, { mode: 0o755 });
  await writeFile(join(root, "agent-browser"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(join(bin, "agent-browser"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const render = { kind: "set", field: "tools.web.fetch.render", value: "auto" } as const;
  const blocked = { kind: "blocked", issues: [{ code: "unsafe-path" }] };
  const review = async (PATH: string, edits: readonly SettingsV2Edit[]) =>
    (await fixture({ tools: { web: { fetch: { provider: "local" } } } }, { live: { PATH } })).edit(edits);
  const pin = (value: string) => ({ kind: "set", field: "tools.web.fetch.browserCommand", value }) as const;
  expect(await review(bin, [render, pin(`${root}/alias/../agent-browser`)])).toMatchObject(blocked);
  expect(await review(`${root}/alias/..`, [render])).toMatchObject(blocked);
  expect(await review(Array(129).fill(bin).join(delimiter), [render])).toMatchObject(blocked);
  expect(await review(Array(128).fill(bin).join(delimiter), [render])).toMatchObject({ kind: "ready" });
  expect(await review(Array(129).fill(bin).join(delimiter), [render, pin(join(root, "agent-browser"))])).toMatchObject({ kind: "ready" });
});

it("reports Win32 browser limitations without hiding or refusing unrelated web edits", async () => {
  const f = await fixture({}, { policy: { account: { platform: "win32" } } });
  const web = parseSettingsV2Snapshot(await f.service.v2.read("web"));
  expect(web.fields.find(({ id }) => id === "tools.web.fetch.browserCommand")).toMatchObject({ unavailable: { code: "path-platform-unsupported" } });
  expect(await f.edit([{ kind: "set", field: "tools.web.fetch.browserCommand", value: "agent-browser" }])).toMatchObject({ kind: "blocked", issues: [{ code: "path-platform-unsupported" }] });
  expect(await f.edit([{ kind: "set", field: "tools.web.search.maxRequestsPerRun", value: 3 }])).toMatchObject({ kind: "ready" });
});

/**
 * A synthetic agent install with its own pinned agent-browser copy. The bytes
 * are an inert script pinned by the test that would leave a sentinel if run.
 */
async function ownBrowserCopy(root: string, sentinel: string) {
  const bytes = Buffer.from(`#!/bin/sh\nprintf ran > '${sentinel}'\nexit 97\n`);
  const pin: BundledAgentBrowserPin = { target: "darwin-arm64", platform: "darwin", arch: "arm64", packageName: "@agent-browser/cli-darwin-arm64",
    version: BUNDLED_AGENT_BROWSER_VERSION, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  const app = join(root, "npm-global", "lib", "node_modules", "@mono-agent", "app");
  const cli = join(app, "node_modules", "@agent-browser", "cli-darwin-arm64");
  await mkdir(join(cli, "bin"), { recursive: true, mode: 0o755 });
  await writeFile(join(app, "package.json"), JSON.stringify({ name: "@mono-agent/app", version: "0.0.0-fixture", optionalDependencies: { [pin.packageName]: pin.version } }), { mode: 0o644 });
  await writeFile(join(cli, "package.json"), JSON.stringify({ name: pin.packageName, version: pin.version, os: ["darwin"], cpu: ["arm64"] }), { mode: 0o644 });
  const bin = join(cli, "bin", "agent-browser");
  await writeFile(bin, bytes, { mode: 0o755 });
  await chmod(bin, 0o755);
  const located = vi.fn((options: { readonly account: SettingsPathIdentity }) =>
    locateBundledAgentBrowser({ ...options, appRoot: app, host: { platform: "darwin", arch: "arm64" }, pins: [pin] }));
  return { app, bin, bytes, located };
}
async function ownBrowserSettings(fetch: Record<string, unknown>) {
  const root = trustedTestScratch("settings-own-browser-"); roots.push(root);
  const sentinel = join(root, "browser-started"), bin = join(root, "bin");
  await mkdir(bin, { mode: 0o755 });
  const own = await ownBrowserCopy(root, sentinel);
  const f = await fixture({ tools: { web: { fetch: { provider: "local", ...fetch } } } }, { live: { PATH: bin }, policy: { bundledAgentBrowser: own.located } });
  const global = async () => {
    const path = join(bin, "agent-browser");
    await writeFile(path, `#!/bin/sh\nprintf ran > '${sentinel}'\nexit 98\n`, { mode: 0o755 });
    return path;
  };
  return { root, sentinel, bin, own, f, global, savedFetch: async () => JSON.parse(await readFile(f.configPath, "utf8")).tools.web.fetch };
}
const browserBinding = { kind: "ready", effects: [{ code: "browser-rendering" }], restartUnavailable: "browser-binding-changed" } as const;
const unsafeBrowser = { kind: "blocked", issues: [{ code: "unsafe-path" }] } as const;
const renderAuto = { kind: "set", field: "tools.web.fetch.render", value: "auto" } as const;
const browserPin = (value: string) => ({ kind: "set", field: "tools.web.fetch.browserCommand", value }) as const;

it("proves the agent's own browser copy for an omitted command only after a complete, empty PATH search, and fences it", async () => {
  const { sentinel, own, f, global, savedFetch } = await ownBrowserSettings({});
  let plan = await f.edit([renderAuto]);
  expect(plan).toMatchObject(browserBinding);
  // The copy is proven with the Settings account, not an ambient identity.
  expect(own.located).toHaveBeenLastCalledWith({ account: expect.objectContaining({ uid: process.getuid!() }) });
  // Metadata drift after Preview: Save refuses, a fresh Preview proves the copy again.
  await utimes(own.bin, new Date(2030, 0, 2), new Date(2030, 0, 2));
  await expect(f.save(plan)).rejects.toMatchObject({ code: "agent_settings_conflict" });
  plan = await f.edit([renderAuto]);
  expect(plan).toMatchObject(browserBinding);
  // Changed bytes: Save refuses and Preview blocks; nothing else is chosen.
  await writeFile(own.bin, Buffer.from(own.bytes.toString().replace("exit 97", "exit 96")));
  await expect(f.save(plan)).rejects.toMatchObject({ code: "agent_settings_conflict" });
  expect(await f.edit([renderAuto])).toMatchObject(unsafeBrowser);
  await writeFile(own.bin, own.bytes);
  plan = await f.edit([renderAuto]);
  // A command that appears on the service PATH after Preview takes over: Save
  // refuses, and the next Preview proves that entry without locating the copy.
  const path = await global();
  await expect(f.save(plan)).rejects.toMatchObject({ code: "agent_settings_conflict" });
  const calls = own.located.mock.calls.length;
  const viaPath = await f.edit([renderAuto]);
  expect(viaPath).toMatchObject(browserBinding);
  expect(own.located).toHaveBeenCalledTimes(calls);
  // And back: once it is gone, that Preview is stale and the copy is proven again.
  await unlink(path);
  await expect(f.save(viaPath)).rejects.toMatchObject({ code: "agent_settings_conflict" });
  await f.save(await f.edit([renderAuto]));
  expect(await savedFetch()).toEqual({ provider: "local", render: "auto" });
  await expect(lstat(sentinel)).rejects.toMatchObject({ code: "ENOENT" });
});

it("never uses the agent's own browser copy for a configured name, path or legacy blank, but does after the setting is cleared", async () => {
  const { root, sentinel, own, f, savedFetch } = await ownBrowserSettings({ render: "auto" });
  for (const value of ["agent-browser", join(root, "missing", "agent-browser")]) expect(await f.edit([browserPin(value)])).toMatchObject(unsafeBrowser);
  const pinned = join(root, "pinned", "agent-browser");
  await mkdir(dirname(pinned), { mode: 0o755 });
  await writeFile(pinned, `#!/bin/sh\nprintf ran > '${sentinel}'\nexit 95\n`, { mode: 0o755 });
  await f.save(await f.edit([browserPin(pinned)]));
  expect(await f.edit([{ kind: "set", field: "tools.web.search.maxRequestsPerRun", value: 3 }])).toMatchObject({ kind: "ready" });
  expect(own.located).not.toHaveBeenCalled();
  // Clearing the pin returns to the default selection, which may use the copy.
  const cleared = await f.edit([{ kind: "unset", field: "tools.web.fetch.browserCommand" }]);
  expect(cleared).toMatchObject(browserBinding);
  expect(own.located).toHaveBeenCalled();
  await f.save(cleared);
  expect(await savedFetch()).toEqual({ provider: "local", render: "auto" });
  // A legacy blank still means the explicit agent-browser: no edit gains the copy.
  const blank = await ownBrowserSettings({ render: "auto", browserCommand: "" });
  expect(await blank.f.edit([{ kind: "unset", field: "tools.web.fetch.browserCommand" }])).toMatchObject({ kind: "blocked" });
  expect(await blank.f.edit([browserPin("agent-browser")])).toMatchObject({ kind: "blocked" });
  expect(blank.own.located).not.toHaveBeenCalled();
  await expect(lstat(sentinel)).rejects.toMatchObject({ code: "ENOENT" });
});

it("restores an omitted browser command only through the same proof of the agent's own copy", async () => {
  const { root, sentinel, own, f, savedFetch } = await ownBrowserSettings({ render: "auto" });
  const pinned = join(root, "pinned", "agent-browser");
  await mkdir(dirname(pinned), { mode: 0o755 });
  await writeFile(pinned, `#!/bin/sh\nprintf ran > '${sentinel}'\nexit 95\n`, { mode: 0o755 });
  await f.save(await f.edit([browserPin(pinned)]));
  expect(own.located).not.toHaveBeenCalled();
  const restore = await f.review({ kind: "undo" });
  expect(restore).toMatchObject({ kind: "ready", effects: expect.arrayContaining([{ code: "browser-rendering" }]) });
  expect(own.located).toHaveBeenCalled();
  await writeFile(own.bin, Buffer.from(own.bytes.toString().replace("exit 97", "exit 96")));
  await expect(f.save(restore)).rejects.toMatchObject({ code: "agent_settings_conflict" });
  expect(await f.review({ kind: "undo" })).toMatchObject({ kind: "blocked" });
  await writeFile(own.bin, own.bytes);
  await f.save(await f.review({ kind: "undo" }));
  expect(await savedFetch()).toEqual({ provider: "local", render: "auto" });
  await expect(lstat(sentinel)).rejects.toMatchObject({ code: "ENOENT" });
});

it("binds the browser copy proof to the complete PATH search and the trusted account, and never treats an unset or invalid PATH as empty", async () => {
  const root = trustedTestScratch("settings-own-browser-proof-"); roots.push(root);
  const bin = join(root, "bin"), later = join(root, "later");
  await mkdir(bin, { mode: 0o755 });
  await mkdir(later, { mode: 0o755 });
  const own = await ownBrowserCopy(root, join(root, "browser-started"));
  const base = { runtime: { model }, context: { identityPath: "IDENTITY.md" } } as const;
  const old = { ...base, tools: { web: { fetch: { provider: "local" } } } } as const;
  const next = { ...base, tools: { web: { fetch: { provider: "local", render: "auto" } } } } as const;
  const before = resolveJsonMonoAgentConfig({ cwd: root, json: old }), after = resolveJsonMonoAgentConfig({ cwd: root, json: next });
  const attest = (input: Partial<SettingsPolicyInput>) => attestChangedSettingsPaths(before, after, old, next,
    { cwd: root, configPath: join(root, "mono-agent.config.json"), env: { PATH: [bin, later].join(delimiter) }, getuid: () => process.getuid!(), ...input });
  for (const env of [{}, { PATH: "" }, { PATH: `${bin}${delimiter}` }, { PATH: "relative-bin" }, { PATH: `${root}/later/../bin` }, { PATH: Array(129).fill(bin).join(delimiter) }]) {
    await expect(attest({ env, bundledAgentBrowser: own.located })).rejects.toBeInstanceOf(UnsafeSettingsPath);
  }
  expect(own.located).not.toHaveBeenCalled();
  // A console or CLI restore runs another installation and supplies no locator.
  await expect(attest({})).rejects.toBeInstanceOf(UnsafeSettingsPath);
  for (const result of [{ kind: "invalid", reason: "declaration" }, { kind: "absent" }, { kind: "unsupported", reason: "platform" }, { kind: "unsupported", reason: "layout" },
    { kind: "invalid", reason: "executable" }] as const satisfies readonly BundledAgentBrowser[]) {
    await expect(attest({ bundledAgentBrowser: async () => result })).rejects.toBeInstanceOf(UnsafeSettingsPath);
  }
  // An entry that appears in any searched directory while the copy is proven invalidates the proof.
  const shadow = join(later, "agent-browser");
  await expect(attest({ bundledAgentBrowser: async (options) => {
    const located = await own.located(options);
    await writeFile(shadow, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    return located;
  } })).rejects.toBeInstanceOf(UnsafeSettingsPath);
  await unlink(shadow);
  const proof = async (account?: SettingsPathIdentity) => {
    const { evidence, browserBindingChanged } = await attest({ bundledAgentBrowser: own.located, ...(account === undefined ? {} : { account }) });
    expect(browserBindingChanged).toBe(true);
    const [searched, tag, selected] = JSON.parse(evidence.at(-1)!) as [string[], string, string];
    expect(tag).toBe("absent");
    return { searched, selected: JSON.parse(selected) as [string, unknown, string] };
  };
  const first = await proof();
  // Every searched directory is part of the proof, not only the first.
  expect(first.searched).toHaveLength(2);
  expect(first.selected[0]).toBe("bundled");
  expect(first.selected[1]).toEqual([process.getuid!(), process.getgid!(), [...process.getgroups!()].sort((a, b) => a - b), process.platform]);
  // A fictional extra group changes who is trusted, not what was proven.
  const other = await proof({ uid: process.getuid!(), gid: process.getgid!(), groups: [...process.getgroups!(), 4242] });
  expect(other.selected[2]).toBe(first.selected[2]);
  expect(other.selected[1]).not.toEqual(first.selected[1]);
});

it("masks credential-bearing legacy URLs and refuses unsafe or bound destinations without echoing them", async () => {
  const f = await fixture({ providers: {
    atlas: { ...atlasProvider, apiKey: "fictional-key-sentinel", apiKeyEnv: "FIXTURE_BOUND_CREDENTIAL" },
    grove: { ...atlasProvider, baseUrl: "http://fake:fictional-pass@127.0.0.1:8000/v1?key=fictional-query" },
  } });
  const [atlas, grove] = await providerRows(f);
  expect(atlas).toMatchObject({ credentialBound: true });
  expect(grove).toMatchObject({ addressUnavailable: "opaque-value", opaque: true });
  expect(grove?.cells.baseUrl).toBeUndefined();
  expect(JSON.stringify(await f.service.v2.read("providers"))).not.toMatch(/fictional-(key|pass|query)|FIXTURE_BOUND_CREDENTIAL/);
  const keepGrove = { handle: grove!.handle, cells: {} };
  for (const cells of [{ type: "ollama" }, { baseUrl: "http://127.0.0.1:9888/v1" }]) {
    expect(await f.edit([providerEdit([{ handle: atlas!.handle, cells }, keepGrove])])).toMatchObject({ kind: "blocked", issues: [{ code: "credential-bound" }] });
  }
  expect(await f.edit([providerEdit([keepGrove])])).toMatchObject({ kind: "blocked", issues: [{ code: "credential-bound" }] });
  expect(await f.edit([providerEdit([{ handle: atlas!.handle, cells: {} }])])).toMatchObject({ kind: "blocked", issues: [{ code: "opaque-row" }] });
  const reviewed = await f.edit([providerEdit([{ handle: atlas!.handle, cells: { enabled: false } }, keepGrove])]);
  expect(reviewed.kind).toBe("ready");
  expect(JSON.stringify(reviewed)).not.toMatch(/fictional-(key|pass|query)|FIXTURE_BOUND_CREDENTIAL/);
  await f.save(reviewed);
  expect(JSON.parse(await readFile(f.configPath, "utf8")).providers.grove.baseUrl).toContain("fictional-query");
});

it("requires exact hosted Ollama and keeps credential attachment and endpoint rollback separate", async () => {
  const f = await fixture({ tools: { web: { search: { backend: "ollama" } } } });
  const address = { kind: "set", field: "tools.web.search.ollama.baseUrl", value: "https://ollama.com" } as const;
  const plan = await f.edit([address]);
  expect(plan).toMatchObject({ kind: "ready", effects: [{ code: "search-audience", order: ["ollama"] }, { code: "ollama-credential-required", strict: true }] });
  await f.save(plan);
  expect(JSON.parse(await readFile(f.configPath, "utf8")).tools.web.search.ollama).toEqual({ baseUrl: "https://ollama.com" });
  const before = { ...f.config, tools: { web: { search: { backend: "ollama", ollama: { baseUrl: "https://ollama.com" } } } } };
  const after = { ...before, tools: { web: { search: { backend: "ollama", ollama: { baseUrl: "https://ollama.com", apiKeyEnv: "FIXTURE_OLLAMA_KEY" } } } } };
  const inverse = await evaluateSettingsInverse(after, before, { cwd: f.cwd, configPath: f.configPath, env: f.env });
  expect(inverse).toMatchObject({ kind: "reviewed", issues: [{ code: "credential-bound", field: "tools.web.search.backend" }] });
  const bound = await fixture(after);
  expect(await bound.edit([{ ...address, value: "http://127.0.0.1:11434" }])).toMatchObject({ kind: "blocked", issues: [{ code: "credential-bound" }] });
});

it("validates provider creation against reserved, canonical, legacy, Pi built-in and intrinsic IDs", async () => {
  const f = await fixture({ providers: { atlas: atlasProvider, local: [{ id: "grove", ...atlasProvider }] } });
  const [atlas] = await providerRows(f);
  const retain = { handle: atlas!.handle, cells: {} };
  for (const cells of [
    ...["atlas", "grove", "local", "piAuthPath", "piNative", "__proto__", "constructor", "prototype", "openai-codex", "ollama", "lmstudio"].map((id) => ({ id, ...atlasProvider })),
    { id: "harbor" }, { id: "harbor", ...atlasProvider, baseUrl: "http://example.com/v1", trustPublicUrl: true },
    { id: "harbor", ...atlasProvider, baseUrl: "https://example.com/v1" },
  ]) expect(await f.edit([providerEdit([retain, { cells }])])).toMatchObject({ kind: "blocked" });
  const presets = ["github-copilot", "openai-codex", "anthropic", "opencode-go", "ollama", "lmstudio"];
  const plan = await f.edit([providerEdit([retain, ...presets.map((id) => ({ cells: { id } }))])]);
  expect(plan).toMatchObject({ kind: "ready", effects: [{ code: "provider-destination" }] });
  await f.save(plan);
  const rows = await providerRows(f);
  const saved = JSON.parse(await readFile(f.configPath, "utf8"));
  for (const id of presets) expect(saved.providers[id]).toEqual({});
  expect(saved.runtime).toEqual(f.config.runtime);
  expect(rows.find(({ cells }) => cells.id === "ollama")).toMatchObject({ afterRestart: true });
  expect(rows.find(({ cells }) => cells.id === "openai-codex")).toMatchObject({ builtin: true });
});

it("preserves opaque provider metadata in targeted edits, validates edited cells and reviews pricing and text eligibility", async () => {
  const pricing = { input_per_million: 1, output_per_million: 1, vendor_metadata: { fictional: "retained" } };
  const models = [{ name: "small", alias: "quick", capabilities: { vendor_dimension: [1, 2], vendor_note: "fictional-retained" }, pricing },
    { name: "large", pricing: { input_per_million: 2, output_per_million: 2 } }, { name: "vector", pricing: { input_per_million: 4, output_per_million: 4 } }];
  const f = await fixture({ providers: { atlas: { ...atlasProvider, models } } });
  const [atlas] = await providerRows(f);
  const [small, large, vector] = atlas!.models!;
  expect(small).toMatchObject({ opaque: true, cells: { name: "small", "pricing.input_per_million": 1 } });
  const editModels = (cells: import("@mono-agent/channel-operator").SettingsV2ModelRowEdit["cells"], third = {}) => f.edit([providerEdit([{ handle: atlas!.handle, cells: {}, models: [
    { handle: small!.handle, cells }, { handle: large!.handle, cells: {} }, { handle: vector!.handle, cells: third },
  ] }])]);
  expect(JSON.stringify(atlas)).not.toContain("fictional-retained");
  expect(await f.edit([providerEdit([{ handle: atlas!.handle, cells: {}, models: [{ handle: large!.handle, cells: {} }] }])])).toMatchObject({ kind: "blocked", issues: [{ code: "opaque-row" }] });
  expect(await editModels({ name: "replacement" })).toMatchObject({ kind: "blocked", issues: [{ code: "opaque-row" }] });
  for (const cells of [{ alias: "large" }, { "capabilities.reasoning_levels": ["not-a-level"] }, { "capabilities.advertised_capabilities": ["bad capability"] }]) {
    expect(await editModels(cells)).toMatchObject({ kind: "blocked", issues: [{ code: "invalid-value" }] });
  }
  const plan = await editModels({ "pricing.input_per_million": 3, "capabilities.max_tokens": 32_000 }, { "capabilities.advertised_capabilities": ["embedding"] });
  expect(plan, JSON.stringify(plan.issues)).toMatchObject({ kind: "ready", effects: [{ code: "embedding-only-route" }, { code: "pricing-probe-changed" }] });
  expect(JSON.stringify(plan)).not.toContain("fictional-retained");
  await f.save(plan);
  expect(JSON.parse(await readFile(f.configPath, "utf8")).providers.atlas.models[0]).toEqual({ ...models[0], capabilities: { vendor_dimension: [1, 2], vendor_note: "fictional-retained", max_tokens: 32_000 }, pricing: { ...pricing, input_per_million: 3 } });
  const undo = await f.review({ kind: "undo" });
  expect(undo.effects).toEqual(expect.arrayContaining([{ code: "pricing-probe-changed" }, { code: "text-route-restored" }]));
  await f.save(undo);
  expect(await readFile(f.configPath, "utf8")).toBe(f.bytes);
});

it("rejects stranding a referenced text route and does not offer a just-saved provider to the old process", async () => {
  const f = await fixture({ runtime: { model: "atlas:quick", fallbacks: [{ model }] }, providers: { atlas: { ...atlasProvider, models: [{ name: "fast", alias: "quick" }] } } });
  const [atlas] = await providerRows(f);
  const [fast] = atlas!.models!;
  for (const edit of [
    providerEdit([]),
    providerEdit([{ handle: atlas!.handle, cells: { enabled: false } }]),
    providerEdit([{ handle: atlas!.handle, cells: {}, models: [] }]),
    providerEdit([{ handle: atlas!.handle, cells: {}, models: [{ handle: fast!.handle, cells: { "capabilities.advertised_capabilities": ["embedding"] } }] }]),
  ]) expect(await f.edit([edit])).toMatchObject({ kind: "blocked", issues: [{ code: "route-stranded", field: "providers" }] });
  await f.save(await f.edit([providerEdit([{ handle: atlas!.handle, cells: {} }, { cells: { id: "grove", ...atlasProvider }, models: [{ cells: { name: "fast" } }] }])]));
  expect((await providerRows(f)).find(({ cells }) => cells.id === "grove")).toMatchObject({ afterRestart: true });
  const route = await f.review({ kind: "edit", basic: [{ kind: "set", field: "runtime.model", value: "grove:fast" }], edits: [] });
  expect(route).toMatchObject({ kind: "blocked" });
});


it("reports the prepared hosted destination in Review and doctor without blocking other search backends", async () => {
  const f = await fixture({ tools: { web: { search: { backend: ["parallel"] } } } });
  const plan = await f.edit([{ kind: "set", field: "tools.web.search.ollama.baseUrl", value: "https://ollama.com" }]);
  expect(plan).toMatchObject({ kind: "ready", effects: [{ code: "ollama-credential-required", strict: false }] });
  await f.save(plan);
  const saved = (await readSettingsJson(f.configPath)).json;
  const doctor = (backend: string[]) => webToolsSection(resolveJsonMonoAgentConfig({ cwd: f.cwd, json: { ...saved,
    tools: { web: { search: { backend, ollama: { baseUrl: "https://ollama.com" } } } } } }), { cwd: f.cwd, configPath: f.configPath, env: f.env, subprocessProbes: false }, false);
  expect(await doctor(["parallel"])).toMatchObject({ status: "ok", details: expect.arrayContaining([expect.stringContaining("not selected and stays unavailable until a key is bound")]) });
  expect(await doctor(["ollama", "parallel"])).toMatchObject({ status: "waiting", details: expect.arrayContaining([expect.stringContaining("Unavailable providers advance to the next entry")]) });
});

it("does not warn when authoring effective Pi retry defaults or replacing legacy numeric spelling", async () => {
  for (const extra of [{}, { providers: { piNative: { piMaxRetries: "2" } } }]) {
    const f = await fixture(extra);
    expect(await f.edit([
      { kind: "set", field: "providers.piNative.piMaxRetries", value: 2 },
      { kind: "set", field: "providers.piNative.maxRetryDelayMs", value: 60_000 },
      { kind: "set", field: "providers.piNative.requestRetryBudgetMs", value: 120_000 },
    ])).toMatchObject({ kind: "ready", effects: [] });
    expect(await f.edit([{ kind: "set", field: "providers.piNative.requestRetryBudgetMs", value: 121_000 }])).toMatchObject({ kind: "ready", effects: [{ code: "pi-retry-cache" }] });
  }
});


it("reports web search unavailable when an already unbound hosted Ollama becomes the only backend", async () => {
  const f = await fixture({ tools: { web: { search: { backend: ["parallel", "ollama"], ollama: { baseUrl: "https://ollama.com" } } } } });
  const plan = await f.edit([{ kind: "set", field: "tools.web.search.backend", value: ["ollama"] }]);
  expect(plan).toMatchObject({ kind: "ready", effects: [{ code: "search-audience", order: ["ollama"] }, { code: "ollama-credential-required", strict: true }] });
  await f.save(plan);
  expect(await f.review({ kind: "undo" })).toMatchObject({ kind: "ready", effects: [{ code: "search-audience", order: ["parallel", "ollama"] }] });
});

it("distinguishes a pricing edit that stops Check access from one that changes its selected model", async () => {
  const f = await fixture({ providers: { atlas: { ...atlasProvider, models: [
    { name: "small", pricing: { input_per_million: 0.1, output_per_million: 0.1 } },
    { name: "large", pricing: { input_per_million: 0.3, output_per_million: 0.3 } },
  ] } } });
  const [atlas] = await providerRows(f);
  const [small, large] = atlas!.models!;
  const plan = await f.edit([providerEdit([{ handle: atlas!.handle, cells: {}, models: [
    { handle: small!.handle, cells: { "pricing.input_per_million": null } },
    { handle: large!.handle, cells: {} },
  ] }])]);
  expect(plan).toMatchObject({ kind: "ready", effects: [{ code: "pricing-probe-unavailable" }] });
  await f.save(plan);
  expect(await f.review({ kind: "undo" })).toMatchObject({ kind: "ready", effects: [{ code: "pricing-probe-changed" }] });
});


it("refuses an OpenAI-compatible provider without an address before candidate loading or publication", async () => {
  const f = await fixture({ providers: { atlas: atlasProvider } });
  const [atlas] = await providerRows(f);
  for (const rows of [[{ handle: atlas!.handle, cells: {} }, { cells: { id: "grove", type: "openai_compat" } }],
    [{ handle: atlas!.handle, cells: { baseUrl: null } }]]) {
    const plan = await f.edit([providerEdit(rows)]);
    expect(plan).toMatchObject({ kind: "blocked", issues: [{ code: "invalid-value", field: "providers" }] });
    expect(plan).not.toHaveProperty("receipt");
    expect(await readFile(f.configPath, "utf8")).toBe(f.bytes);
  }
});

it("does not run the web-control transaction during settings Preview", async () => {
  const f = await fixture();
  const directory = join(f.cwd, "fictional-web-control");
  await mkdir(directory, { mode: 0o700 });
  await writeFile(join(directory, "state.json"), '{"schema":"mono-agent.web-control.v1","buckets":{}}', { mode: 0o600 });
  const actual = webControl.inspectWebControl;
  const inspect = vi.spyOn(webControl, "inspectWebControl").mockImplementation(() => actual(directory));
  try {
    expect(await f.edit([{ kind: "set", field: "tools.web.coordination", value: "host" }])).toMatchObject({ kind: "ready" });
    expect(inspect).not.toHaveBeenCalled();
    expect(await readdir(directory)).toEqual(["state.json"]);
    expect(await readFile(f.configPath, "utf8")).toBe(f.bytes);
  } finally { inspect.mockRestore(); }
});


it("records forbidden I/O even when a caller swallows the refusal", () => {
  for (const attempt of [() => new net.Server().listen(0), () => new net.Socket().connect(0), () => dns.lookup("example.com", () => undefined),
    () => dnsPromises.lookup("example.com"), () => fetch("https://example.com"), () => resolveConfiguredChannelPlugins({ cwd: "", env: {}, configPath: "" }),
    () => deliverWebNotification(undefined as never), () => dns.resolve4("example.com", () => undefined), () => dns.resolve6("example.com", () => undefined),
    () => dnsPromises.resolveAny("example.com"), () => new dns.Resolver(), () => new dnsPromises.Resolver()]) {
    try { void attempt(); } catch { /* The recorder, not the exception, is the assertion. */ }
  }
  expect(probes.splice(0)).toEqual(["listen", "connect", "dns", "dns", "fetch", "plugin", "notify", "dns", "dns", "dns", "dns", "dns"]);
});

const channelEdit = (edits: readonly SettingsV2Edit[]): SettingsV2Intent => ({ kind: "edit", basic: [], edits });
it("keeps Telegram saved and loaded watchdog values separate through Save, Undo and a channel stop", async () => {
  const f = await fixture({ telegram: { enabled: false } }, { durable: true, readTelegramPollWatchdog: () => loadedTelegramPollWatchdog(controller) });
  const controller = listenerController(f, false);
  controller.loadedChannelConfigs!.set("telegram", {});
  controller.statuses.set("telegram", { kind: "running", summary: {} });
  const snapshot = async () => parseSettingsV2Snapshot(await f.service.v2.read("telegram"));
  expect((await snapshot()).loadedTelegramPollWatchdogMs).toBe(120000);
  const plan = await f.review(channelEdit([{ kind: "set", field: "telegram.pollWatchdogMs", value: 0 }]), ["telegram"]);
  expect(plan).toMatchObject({ kind: "ready", effects: [{ code: "telegram-poll-watchdog-changed", channel: "telegram",
    pollWatchdog: { beforeMs: 120000, afterMs: 0 } }] });
  await f.save(plan);
  const saved = await snapshot();
  expect(saved.fields).toContainEqual({ id: "telegram.pollWatchdogMs", saved: { state: "value", value: 0 } });
  expect(saved.loadedTelegramPollWatchdogMs).toBe(120000);
  expect(await f.review({ kind: "undo" }, ["telegram"])).toMatchObject({ kind: "ready", effects: [{ code: "telegram-poll-watchdog-changed", channel: "telegram",
    pollWatchdog: { beforeMs: 0, afterMs: 120000 } }] });
  controller.loadedChannelConfigs!.set("telegram", { pollWatchdogMs: 0 });
  expect((await snapshot()).loadedTelegramPollWatchdogMs).toBe(0);
  controller.statuses.set("telegram", { kind: "disabled", reason: "Synthetic stop" });
  expect((await snapshot()).loadedTelegramPollWatchdogMs).toBeUndefined();
  expect((await f.service.v2.read("slack")).loadedTelegramPollWatchdogMs).toBeUndefined();
});

it("reviews explicit Telegram All, keeps the limited list, and masks inverse effects from legacy v2", async () => {
  const f = await fixture({ telegram: { enabled: false, allowedChatIds: ["101"] } });
  const intent = channelEdit([{ kind: "set", field: "telegram.allowAllChats", value: true }]);
  await expect(f.review(intent)).rejects.toMatchObject({ code: "agent_settings_unsupported" });
  const plan = await f.review(intent, ["telegram"]);
  expect(plan).toMatchObject({ kind: "ready", effects: [{ code: "channel-allow-all", channel: "telegram", count: 1 }] });
  await f.save(plan);
  expect(JSON.parse(await readFile(f.configPath, "utf8")).telegram).toEqual({ enabled: false, allowedChatIds: ["101"], allowAllChats: true });
  expect(await f.review({ kind: "undo" })).toMatchObject({ kind: "ready", effects: [{ code: "other-config-restored" }] });
  const inverse = await f.review({ kind: "undo" }, ["telegram"]);
  expect(inverse).toMatchObject({ kind: "ready", effects: [{ code: "channel-audience-changed", channel: "telegram" }] });
  await f.save(inverse);
  expect(await readFile(f.configPath, "utf8")).toBe(f.bytes);
  expect(await f.review(channelEdit([{ kind: "set", field: "telegram.allowedChatIds", value: [] }]), ["telegram"])).toMatchObject({ kind: "blocked", issues: [{ code: "needs-audience", field: "telegram.allowedChatIds" }] });
});

it("checks disabled channel rows without requiring or returning a token", async () => {
  const f = await fixture({ telegram: { allowedChatIds: ["101"] }, slack: { enabled: false, allowedChannelIds: ["CGROVE01"] } });
  for (const [group, edit, code] of [
    ["telegram", { kind: "rows", field: "telegram.commands", rows: [{ cells: { command: "/harvest", description: "Garden note" } }, { cells: { command: "harvest", description: "Another note" } }] }, "invalid-value"],
    ["telegram", { kind: "rows", field: "telegram.topics", rows: [{ cells: { chatId: "102", topicId: 1 } }] }, "topic-chat"],
    ["slack", { kind: "rows", field: "slack.shortcuts", rows: [{ cells: { callbackId: "garden", prompt: "Summarize the garden", threadReply: true } }] }, "thread-reply-needs-ack"],
  ] as const) {
    expect(await f.review(channelEdit([edit]), [group])).toMatchObject({ kind: "blocked", issues: [{ code, field: edit.field }] });
  }
  const plan = await f.review(channelEdit([{ kind: "rows", field: "telegram.topics", rows: [{ cells: { chatId: "102", topicId: 1 } }] },
    { kind: "set", field: "telegram.allowAllChats", value: true }]), ["telegram"]);
  expect(plan.kind).toBe("ready");
  await f.save(plan);
  expect((await f.service.v2.read("telegram")).channelSetup).toMatchObject({ activation: { code: "needs-token", target: "bot" } });
});

it("uses durable dotenv for guided activation and refuses drift at Save and Undo", async () => {
  const f = await fixture({ telegram: { allowedChatIds: ["101"] } }, { durable: true });
  const path = join(f.cwd, "channel-test.env");
  const enable = channelEdit([{ kind: "set", field: "telegram.enabled", value: true }]);
  expect(await f.review(enable, ["telegram"])).toMatchObject({ kind: "blocked", issues: [{ code: "needs-token", field: "telegram.enabled" }] });
  const fake = ["fictional", "test", "credential"].join("-");
  const bytes = `MONO_AGENT_TELEGRAM_BOT_TOKEN=${fake}\n`;
  await writeFile(path, bytes, { mode: 0o600 });
  const plan = await f.review(enable, ["telegram"]);
  expect(plan).toMatchObject({ kind: "ready", effects: [{ code: "channel-activation", channel: "telegram", before: "Off", after: "On" }] });
  expect(JSON.stringify([plan, await f.service.v2.read("telegram")])).not.toContain(fake);
  await writeFile(path, bytes + "# changed\n");
  await expect(f.save(plan)).rejects.toMatchObject({ code: "agent_settings_conflict" });
  await f.save(await f.review(enable, ["telegram"]));
  const undo = await f.review({ kind: "undo" }, ["telegram"]);
  await writeFile(path, bytes);
  await expect(f.save(undo)).rejects.toMatchObject({ code: "agent_settings_conflict" });
});

it("projects environment ownership, locks oversize lists, and reviews Slack default channel reordering", async () => {
  const f = await fixture({ telegram: { allowedChatIds: Array.from({ length: 33 }, (_, i) => String(i + 100)) }, slack: { allowedChannelIds: ["CGROVE01", "CHARBOR02"] } }, { durable: true });
  await writeFile(join(f.cwd, "channel-test.env"), "MONO_AGENT_SLACK_STRIP_MENTION_TEXT=false\n", { mode: 0o600 });
  expect((await f.service.v2.read("telegram")).fields).toEqual(expect.arrayContaining([expect.objectContaining({ id: "telegram.allowedChatIds", saved: { state: "oversized", count: 33 }, unavailable: { code: "collection-too-large" } })]));
  expect((await f.service.v2.read("slack")).fields).toEqual(expect.arrayContaining([expect.objectContaining({ id: "slack.stripMentionText", environment: "MONO_AGENT_SLACK_STRIP_MENTION_TEXT" })]));
  expect(await f.review(channelEdit([{ kind: "set", field: "slack.allowedChannelIds", value: ["CHARBOR02", "CGROVE01"] }]), ["slack"])).toMatchObject({ kind: "ready", effects: [{ code: "channel-audience-changed", label: "default channel", before: "CGROVE01", after: "CHARBOR02" }] });
  expect(await f.review(channelEdit([{ kind: "set", field: "slack.stripMentionText", value: true }]), ["slack"])).toMatchObject({ kind: "blocked", issues: [{ code: "environment", field: "slack.stripMentionText" }] });
});

it.each([[true, false, "pricing-probe-unavailable"], [false, true, "pricing-probe-unavailable"], [true, true, undefined]] as const)("compares Check access selection when the model list changes (priced %s + priced %s)", async (priced, newPriced, effect) => {
  const f = await fixture({ providers: { atlas: { ...atlasProvider, models: [{ name: "small", ...(priced ? { pricing: { input_per_million: 0.1, output_per_million: 0.1 } } : {}) }] } } });
  const [atlas] = await providerRows(f);
  const plan = await f.edit([providerEdit([{ handle: atlas!.handle, cells: {}, models: [{ handle: atlas!.models![0]!.handle, cells: {} },
    { cells: { name: "large", ...(newPriced ? { "pricing.input_per_million": 0.4, "pricing.output_per_million": 0.4 } : {}) } }] }])]);
  expect(plan).toMatchObject({ kind: "ready", effects: effect === undefined ? [] : [{ code: effect }] });
});

it("reviews and confirms env-owned activation through the settings service without writing config or tokens", async () => {
  const f = await fixture({ telegram: { enabled: false, allowedChatIds: ["101"] } }, { durable: true });
  const dotenv = join(f.cwd, "channel-test.env");
  await writeFile(dotenv, "MONO_AGENT_TELEGRAM_ENABLED=true\nMONO_AGENT_TELEGRAM_BOT_TOKEN=fictional-value\n", { mode: 0o600 });
  await withCredentialPublication(f.configPath, () => beginCredentialPublication(f.configPath, dotenv, "telegram"));
  expect(parseSettingsV2Snapshot(await f.service.v2.read("telegram"))).toMatchObject({ channelSetup: { bot: "stored", confirmStoredTokens: true } });
  const plan = await f.review({ kind: "credential-reconcile", card: "telegram", choice: "confirm-stored-tokens" }, ["telegram"]);
  expect(plan).toMatchObject({ kind: "ready", changes: [], restartChannel: "telegram" });
  expect(plan).not.toHaveProperty("clearWithoutConfig");
  const secrets = await readFile(dotenv, "utf8");
  await f.save(plan);
  expect(await readFile(f.configPath, "utf8")).toBe(f.bytes);
  expect(await readFile(dotenv, "utf8")).toBe(secrets);
  expect(hasCredentialFence(f.configPath)).toBe(false);
});

it("reports unreadable fences distinctly and leaves unrelated reviews available when dotenv is unsafe", async () => {
  const f = await fixture({ telegram: { enabled: false, allowedChatIds: ["101"] } }, { durable: true });
  const dotenv = join(f.cwd, "channel-test.env");
  const target = join(f.cwd, "terminal-managed.env");
  await writeFile(target, "# Fixture\n", { mode: 0o600 });
  await symlink(target, dotenv);
  expect(await f.edit([{ kind: "set", field: "subagents.maxConcurrent", value: 2 }])).toMatchObject({ kind: "ready" });
  expect(f.readDurableEnvironment).not.toHaveBeenCalled();
  const reviewChannel = (field: "telegram.enabled" | "telegram.projects.enabled") =>
    f.review({ kind: "edit", basic: [], edits: [{ kind: "set", field, value: true }] }, ["telegram"]);
  expect(await reviewChannel("telegram.enabled")).toMatchObject({ kind: "blocked", issues: [{ code: "durable-env-unavailable" }] });
  expect(await reviewChannel("telegram.projects.enabled")).toMatchObject({ kind: "ready" });
  const fence = await withCredentialPublication(f.configPath, () => beginCredentialPublication(f.configPath, dotenv, "telegram"));
  await writeFile(credentialFencePath(fence.configPath), "{", { mode: 0o600 });
  expect(parseSettingsV2Snapshot(await f.service.v2.read("telegram"))).toMatchObject({ channelSetup: { activation: { code: "credential-fence-unreadable" } } });
  const edit = { kind: "edit", basic: [], edits: [{ kind: "set", field: "subagents.maxConcurrent", value: 2 }] } as const;
  const unrelated = await f.review(edit, ["telegram"]);
  expect(unrelated).toMatchObject({ kind: "ready", restartUnavailable: "credential-setup-unfinished" });
  expect(unrelated).not.toHaveProperty("restartChannel");
  expect(await f.review({ kind: "credential-reconcile", card: "telegram", choice: "keep-disabled" }, ["telegram"]))
    .toMatchObject({ kind: "blocked", issues: [{ code: "credential-fence-unreadable" }] });
  const { process, revision } = await f.service.read();
  expect(await f.service.preview({ version: 1, process, revision, intent: { kind: "edit", edits: [{ kind: "set", field: "agent.name", value: "Atlas" }] } }))
    .toMatchObject({ kind: "ready" });
});


it("uses the credential service's startup shadow in the public channel snapshot", async () => {
  const name = "MONO_AGENT_TELEGRAM_BOT_TOKEN";
  const f = await fixture({ telegram: { enabled: false, allowedChatIds: ["101"] } },
    { durable: true, startupShadow: true, live: { [name]: "fictional-shell-value" } });
  const snapshot = parseSettingsV2Snapshot(await f.service.v2.read("telegram"));
  expect(snapshot.channelSetup).toEqual({ bot: "set-elsewhere" });
  expect(JSON.stringify(snapshot)).not.toContain("fictional-shell-value");
});


// v0.30.0 rejects unknown envelope keys and enum members before decoding the
// unchanged Delegation payload. Keep this boundary fixed, unlike the new codec.
function decodeV030Preview(raw: SettingsV2Preview) {
  const keys = ["version", "process", "revision", "intent", "kind", "changes", "basicChanges", "effects", "warnings", "basicIssues", "issues", "receipt", "expiresAt", "sandbox", "restartUnavailable"];
  if (Object.keys(raw).some((key) => !keys.includes(key)) || !["edit", "undo", "subagents-enable"].includes(raw.intent)
    || (raw.restartUnavailable !== undefined && !["mcp-binding-changed", "prompt-binding-changed", "browser-binding-changed"].includes(raw.restartUnavailable))) {
    throw new Error("Invalid v0.30.0 Preview.");
  }
  return parseSettingsV2Preview(raw);
}

it.each(["telegram", "webhook", "openai-api"] as const)("keeps a legacy v0.30.0 Preview decodable but refuses its Save and restart with a %s fence", async (card) => {
  const f = await fixture({}, { durable: true, managed: true });
  await withCredentialPublication(f.configPath, () => beginCredentialPublication(f.configPath, f.dotenvPath, card));
  const { process, revision } = await f.service.v2.read("providers");
  const wire = { version: 2, process, revision, intent: { kind: "edit", basic: [], edits: [{ kind: "set", field: "providers.piNative.piMaxRetries", value: 2 }] } } as const;
  const raw = await f.service.v2.preview(wire);
  const legacy = decodeV030Preview(raw);
  expect(legacy).toMatchObject({ kind: "ready", changes: [{ field: "providers.piNative.piMaxRetries" }] });
  if (legacy.kind !== "ready") throw new Error("Expected a ready Preview.");
  const negotiated = await f.service.v2.preview({ ...wire, groups: [] });
  expect(negotiated).toMatchObject({ kind: "ready", restartUnavailable: "credential-setup-unfinished" });
  expect(() => decodeV030Preview(negotiated)).toThrow("Invalid v0.30.0 Preview.");
  const onAccepted = vi.fn();
  await expect(f.service.v2.saveAndRestart!({ version: 2, process, receipt: legacy.receipt, confirmed: true, operationId: "fixture-fenced" },
    { signal: new AbortController().signal, onAccepted })).rejects.toMatchObject({ code: "agent_settings_blocked" });
  expect(onAccepted).not.toHaveBeenCalled();
  expect(f.loadProofKey).not.toHaveBeenCalled();
  expect(await readFile(f.configPath, "utf8")).toBe(f.bytes);
  await expect(f.service.v2.save({ version: 2, process, receipt: legacy.receipt, confirmed: true })).resolves.toMatchObject({ kind: "saved" });
  expect(hasCredentialFence(f.configPath)).toBe(true);
});

it.each([
  ["true with no token", "MONO_AGENT_TELEGRAM_ENABLED=true\n", false],
  ["false with no token", "MONO_AGENT_TELEGRAM_ENABLED=false\n", false],
  ["false with a stored token", "MONO_AGENT_TELEGRAM_ENABLED=false\nMONO_AGENT_TELEGRAM_BOT_TOKEN=fictional-value\n", true],
] as const)("clears only the hold when environment-owned activation is %s through settings", async (_label, original, confirms) => {
  const f = await fixture({ telegram: { enabled: true, allowedChatIds: ["101"] } }, { durable: true });
  const dotenv = join(f.cwd, "channel-test.env");
  await writeFile(dotenv, original, { mode: 0o600 });
  await withCredentialPublication(f.configPath, () => beginCredentialPublication(f.configPath, dotenv, "telegram"));
  expect(parseSettingsV2Snapshot(await f.service.v2.read("telegram"))).toMatchObject({ channelSetup: { clearWithoutConfig: true, confirmStoredTokens: confirms } });
  const plan = await f.review({ kind: "credential-reconcile", card: "telegram", choice: "keep-disabled" }, ["telegram"]);
  expect(plan).toMatchObject({ kind: "ready", clearWithoutConfig: true, changes: [], effects: [] });
  await expect(f.save(plan)).resolves.toMatchObject({ kind: "saved" });
  expect(await readFile(f.configPath, "utf8")).toBe(f.bytes);
  expect(await readFile(dotenv, "utf8")).toBe(original);
  expect(hasCredentialFence(f.configPath)).toBe(false);
});

it.each([
  ["config owns activation", "telegram", "MONO_AGENT_TELEGRAM_BOT_TOKEN=fictional-value\n"],
  ["no Telegram token is stored", "telegram", "MONO_AGENT_TELEGRAM_ENABLED=true\n"],
  ["only one Slack token is stored", "slack", "MONO_AGENT_SLACK_ENABLED=true\nMONO_AGENT_SLACK_BOT_TOKEN=fictional-value\n"],
] as const)("refuses Confirm stored tokens through settings when %s", async (_label, card, original) => {
  const f = await fixture({}, { durable: true });
  const dotenv = join(f.cwd, "channel-test.env");
  await writeFile(dotenv, original, { mode: 0o600 });
  await withCredentialPublication(f.configPath, () => beginCredentialPublication(f.configPath, dotenv, card));
  const result = await f.review({ kind: "credential-reconcile", card, choice: "confirm-stored-tokens" }, [card]);
  expect(result).toMatchObject({ kind: "blocked", issues: [{ code: "candidate-invalid" }] });
  expect(result).not.toHaveProperty("receipt");
  if (card === "slack") {
    expect((await f.service.v2.read(card)).channelSetup).not.toHaveProperty("clearWithoutConfig");
    expect(await f.review({ kind: "credential-reconcile", card, choice: "keep-disabled" }, [card])).toMatchObject({ kind: "blocked" });
  }
  expect(await readFile(f.configPath, "utf8")).toBe(f.bytes);
  expect(await readFile(dotenv, "utf8")).toBe(original);
  expect(hasCredentialFence(f.configPath)).toBe(true);
});

it("keeps the fence when dotenv changes after settings Save re-attests and before clear", async () => {
  const f = await fixture({}, { durable: true });
  const dotenv = join(f.cwd, "channel-test.env");
  const original = "MONO_AGENT_TELEGRAM_ENABLED=true\nMONO_AGENT_TELEGRAM_BOT_TOKEN=fictional-value\n";
  const changed = original + "# Owner edit at the last boundary\n";
  await writeFile(dotenv, original, { mode: 0o600 });
  await withCredentialPublication(f.configPath, () => beginCredentialPublication(f.configPath, dotenv, "telegram"));
  const plan = await f.review({ kind: "credential-reconcile", card: "telegram", choice: "confirm-stored-tokens" }, ["telegram"]);
  expect(plan).toMatchObject({ kind: "ready" });
  const clear = fences.clearCredentialPublication;
  const inject = vi.spyOn(fences, "clearCredentialPublication").mockImplementation(async (...args) => {
    await writeFile(dotenv, changed);
    return clear(...args);
  });
  try {
    await expect(f.save(plan)).rejects.toMatchObject({ code: "agent_settings_outcome_unknown" });
    expect(inject).toHaveBeenCalledOnce();
    expect(hasCredentialFence(f.configPath)).toBe(true);
    expect(await readFile(dotenv, "utf8")).toBe(changed);
    expect(await readFile(f.configPath, "utf8")).toBe(f.bytes);
  } finally { inject.mockRestore(); }
});


it.each([
  { label: "an inline token exists", activation: "true", inlineToken: true, storedToken: false, choice: "keep-disabled" },
  { label: "activation is invalid with a stored token", activation: "maybe", inlineToken: false, storedToken: true, choice: "confirm-stored-tokens" },
  { label: "activation is invalid without a token", activation: "maybe", inlineToken: false, storedToken: false, choice: "keep-disabled" },
  { label: "Telegram is on with a stored token", activation: "true", inlineToken: false, storedToken: true, choice: "keep-disabled" },
] as const)("refuses $choice while $label", async ({ activation, inlineToken, storedToken, choice }) => {
  const f = await fixture({ telegram: { enabled: false, allowedChatIds: ["101"], ...(inlineToken ? { botToken: "fictional-inline-value" } : {}) } }, { durable: true });
  const dotenv = join(f.cwd, "channel-test.env");
  const original = `MONO_AGENT_TELEGRAM_ENABLED=${activation}\n${storedToken ? "MONO_AGENT_TELEGRAM_BOT_TOKEN=fictional-stored-value\n" : ""}`;
  await writeFile(dotenv, original, { mode: 0o600 });
  await withCredentialPublication(f.configPath, () => beginCredentialPublication(f.configPath, dotenv, "telegram"));
  const snapshot = parseSettingsV2Snapshot(await f.service.v2.read("telegram"));
  expect(snapshot.channelSetup).toMatchObject({ bot: inlineToken ? "set-elsewhere" : storedToken ? "stored" : "not-set",
    confirmStoredTokens: activation === "true" && storedToken });
  expect(snapshot.channelSetup).not.toHaveProperty("clearWithoutConfig");
  expect(JSON.stringify(snapshot)).not.toContain("fictional-inline-value");
  const plan = await f.review({ kind: "credential-reconcile", card: "telegram", choice }, ["telegram"]);
  expect(plan).toMatchObject({ kind: "blocked", issues: [{ code: "candidate-invalid" }] });
  expect(plan).not.toHaveProperty("receipt");
  expect(hasCredentialFence(f.configPath)).toBe(true);
  expect(await readFile(f.configPath, "utf8")).toBe(f.bytes);
  expect(await readFile(dotenv, "utf8")).toBe(original);
});

it("does not mark config-owned Keep disabled as a clear-only Preview", async () => {
  const f = await fixture({ telegram: { enabled: true, allowedChatIds: ["101"] } }, { durable: true });
  const dotenv = join(f.cwd, "channel-test.env");
  await writeFile(dotenv, "MONO_AGENT_TELEGRAM_BOT_TOKEN=fictional-stored-value\n", { mode: 0o600 });
  await withCredentialPublication(f.configPath, () => beginCredentialPublication(f.configPath, dotenv, "telegram"));
  const preview = await f.review({ kind: "credential-reconcile", card: "telegram", choice: "keep-disabled" }, ["telegram"]);
  expect(preview).toMatchObject({ kind: "ready", changes: [{ field: "telegram.enabled", before: { state: "value", value: true }, after: { state: "value", value: false } }] });
  expect(preview).not.toHaveProperty("clearWithoutConfig");
});

it("binds default Cron and Webhook folder inputs to Save and Undo without making probes", async () => {
  const f = await fixture();
  const cron = join(f.cwd, "cron");
  const webhook = join(f.cwd, "webhook");
  await mkdir(cron);
  await mkdir(webhook);
  await writeFile(join(cron, "fixture.md"), "---\nexpression: '* * * * *'\npreflight: '[\"/bin/ps\"]'\n---\nFictional cron-only text.\n");
  const endpoint = join(webhook, "fixture.md");
  await writeFile(endpoint, "---\npath: /fixture\nnotify: true\n---\nFictional endpoint-only text.\n");
  const edit = [{ kind: "set", field: "tools.allowedTools", value: ["Read", "Glob"] }] as const;
  const save = await f.edit(edit);
  expect(save).toMatchObject({ kind: "ready" });
  expect(JSON.stringify(save)).not.toContain("only text");
  await writeFile(endpoint, "---\npath: /replacement\n---\nChanged proof.\n");
  await expect(f.save(save)).rejects.toMatchObject({ code: "agent_settings_conflict" });
  expect(await readFile(f.configPath, "utf8")).toBe(f.bytes);
  await f.save(await f.edit(edit));
  const saved = await readFile(f.configPath, "utf8");
  const undo = await f.review({ kind: "undo" });
  expect(undo).toMatchObject({ kind: "ready" });
  await writeFile(join(cron, "another.md"), "---\nexpression: '* * * * *'\n---\nAdditional fixture.\n");
  await expect(f.save(undo)).rejects.toMatchObject({ code: "agent_settings_conflict" });
  expect(await readFile(f.configPath, "utf8")).toBe(saved);
  expect(probes).toEqual([]);
});

it("locks an oversized retained default using the existing safe-path wire reason", async () => {
  const f = await fixture();
  await mkdir(join(f.cwd, "webhook"));
  await writeFile(join(f.cwd, "webhook", "fixture.md"), Buffer.alloc(65_537));
  const edit = [{ kind: "set", field: "tools.allowedTools", value: ["Glob"] }] as const;
  expect(await f.edit(edit)).toMatchObject({ kind: "blocked", issues: [{ code: "unsafe-path" }] });
  expect(await readFile(f.configPath, "utf8")).toBe(f.bytes);
});

it.each([["webhook", "webhook", "WEBHOOK"], ["openai-api", "openaiApi", "OPENAI"]] as const)("enforces %s listener admission, real source drift and inverse negotiation without probes", async (group, prefix, envName) => {
  const key = `MONO_AGENT_${envName}_API_KEY`;
  const f = await fixture({ [prefix]: { enabled: false, host: "localhost", port: 0 } }, { durable: true, live: { [key]: "fictional-process-bearer" } });
  const draft = (edits: readonly SettingsV2Edit[]) => f.review({ kind: "edit", basic: [], edits }, [group]);
  const state = parseSettingsV2Snapshot(await f.service.v2.read(group));
  expect(state.listener).toMatchObject({ saved: { host: "localhost", port: 0 }, bearer: "this-run-only", durableBearer: false, inEffect: { state: "unknown" } });
  expect(JSON.stringify(state)).not.toContain("fictional-process-bearer");
  expect(await draft([{ kind: "set", field: `${prefix}.host`, value: "harbor.example.com" }])).toMatchObject({ kind: "blocked", issues: [{ code: "invalid-value", field: `${prefix}.host` }] });
  const expose = [{ kind: "set", field: `${prefix}.host`, value: "192.0.2.10" }, { kind: "set", field: `${prefix}.port`, value: 8787 },
    { kind: "set", field: `${prefix}.enabled`, value: true }] as const;
  await expect(f.edit(expose)).rejects.toMatchObject({ code: "agent_settings_unsupported" });
  expect(await draft(expose)).toMatchObject({ kind: "blocked", issues: expect.arrayContaining([{ code: "invalid-value", field: `${prefix}.allowNonLoopback` }]) });
  const other = [...expose, { kind: "set", field: `${prefix}.allowNonLoopback`, value: true }] as const;
  expect(await draft(other)).toMatchObject({ kind: "blocked", issues: [{ code: "needs-bearer", field: `${prefix}.allowNonLoopback` }] });
  const store = () => writeFile(f.dotenvPath, `${key}=fictional-durable-bearer\n`, { mode: 0o600 });
  await store();
  const plan = await draft(other);
  expect(plan).toMatchObject({ kind: "ready", effects: [
    { code: "channel-activation", channel: group, after: "On" },
    { code: "listener-exposure-changed", channel: group, address: "192.0.2.10", port: 8787 },
    { code: "listener-auth-changed", channel: group, address: "192.0.2.10", port: 8787 },
  ] });
  expect(JSON.stringify(plan)).not.toContain("fictional-durable-bearer");
  await unlink(f.dotenvPath);
  await expect(f.save(plan)).rejects.toMatchObject({ code: "agent_settings_conflict" });
  await store();
  await f.save(await draft(other));
  // Retained hostname can remain, but Undo must not author a different hostname.
  const inverse = await f.review({ kind: "undo" }, [group]);
  expect(inverse).toMatchObject({ kind: "blocked", issues: [{ code: "invalid-value", field: `${prefix}.host` }] });
  expect(await f.review({ kind: "undo" }, ["telegram"])).toMatchObject({ kind: "blocked", issues: [{ code: "candidate-invalid" }] });
});

it("runs the effective listener evaluator in Undo with scope filtering and no dependency probes", async () => {
  const f = await fixture({ webhook: { enabled: true, host: "192.0.2.10", port: 0, allowNonLoopback: true, maxAttachmentBytes: 1234567, retentionMs: 120000, maxStoredRequests: 60 } }, { durable: true });
  await writeFile(f.dotenvPath, "MONO_AGENT_WEBHOOK_API_KEY=fictional-durable-bearer\n", { mode: 0o600 });
  const plan = await f.review({ kind: "edit", basic: [], edits: [{ kind: "set", field: "webhook.enabled", value: false }] }, ["webhook"]);
  expect(plan.effects.map(({ code }) => code)).not.toContain("listener-auth-changed");
  await f.save(plan);
  expect(await f.review({ kind: "undo" })).toMatchObject({ kind: "ready", changes: [], effects: [{ code: "other-config-restored" }] });
  const undo = await f.review({ kind: "undo" }, ["webhook"]);
  expect(undo).toMatchObject({ kind: "ready", effects: expect.arrayContaining([
    { code: "listener-exposure-changed", channel: "webhook", address: "192.0.2.10", port: 0, before: "Not exposed", after: "Other machines" },
    { code: "attachment-budget-changed", channel: "webhook", mb: 1.234567, before: "20.97152 MB", after: "1.234567 MB" },
    { code: "channel-retention-changed", channel: "webhook", retention: { beforeMs: 300000, afterMs: 120000, beforeCount: 100, afterCount: 60 } },
  ]) });
  await unlink(f.dotenvPath);
  expect(await f.review({ kind: "undo" }, ["webhook"])).toMatchObject({ kind: "blocked", issues: [{ code: "needs-bearer", field: "webhook.allowNonLoopback" }] });
  await expect(f.save(undo)).rejects.toMatchObject({ code: "agent_settings_conflict" });
});

it("reviews a zero Webhook watchdog as a changed default run limit in Save and Undo", async () => {
  const f = await fixture({ webhook: { enabled: true } }, { durable: true });
  const plan = await f.review({ kind: "edit", basic: [], edits: [{ kind: "set", field: "webhook.maxRunMs", value: 0 }] }, ["webhook"]);
  expect(plan).toMatchObject({ kind: "ready", changes: [{ field: "webhook.maxRunMs", before: { state: "unset" }, after: { state: "value", value: 0 } }],
    effects: [{ code: "webhook-run-limit-changed", channel: "webhook", runLimit: { beforeMs: 1200000, afterMs: 0 } }] });
  await f.save(plan);
  expect(await f.review({ kind: "undo" }, ["webhook"])).toMatchObject({ kind: "ready",
    effects: [{ code: "webhook-run-limit-changed", channel: "webhook", runLimit: { beforeMs: 0, afterMs: 1200000 } }] });
});

it("locks environment-owned listener fields and ignores no-op defaults without blocking keyless loopback", async () => {
  const f = await fixture({ openaiApi: { enabled: true, host: "localhost" } }, { durable: true });
  await writeFile(f.dotenvPath, "MONO_AGENT_OPENAI_API_MODEL_ID=harbor\n", { mode: 0o600 });
  const snapshot = parseSettingsV2Snapshot(await f.service.v2.read("openai-api"));
  expect(snapshot.fields.find(({ id }) => id === "openaiApi.modelId")).toMatchObject({ environment: "MONO_AGENT_OPENAI_API_MODEL_ID", saved: { state: "value", value: "harbor" } });
  const preview = (edits: readonly SettingsV2Edit[]) => f.review({ kind: "edit", basic: [], edits }, ["openai-api"]);
  expect(await preview([{ kind: "set", field: "openaiApi.modelId", value: "atlas" }])).toMatchObject({ kind: "blocked", issues: [{ code: "environment", field: "openaiApi.modelId" }] });
  expect(await preview([{ kind: "set", field: "openaiApi.basePath", value: "/:pattern" }])).toMatchObject({ kind: "blocked", issues: [{ code: "invalid-value", field: "openaiApi.basePath" }] });
  expect(await preview([{ kind: "set", field: "openaiApi.port", value: 0 }])).toMatchObject({ kind: "ready", effects: [] });
});


function listenerController(f: Awaited<ReturnType<typeof fixture>>, withDotenv: boolean): ChannelsControllerPort {
  const statuses: ChannelsControllerPort["statuses"] = new Map();
  return {
    cwd: f.cwd, env: f.env, configReadPath: f.configPath, configPath: f.configPath, ...(withDotenv ? { dotenvPath: f.dotenvPath } : {}),
    channelStartGenerations: new Map(), statuses, startsInFlight: new Map(), loadedChannelConfigs: new Map(), running: new Map(),
    setStatus(id: string, status: Parameters<ChannelsControllerPort["setStatus"]>[1]) { statuses.set(id, status); return status; },
    rememberSelectedSkills: vi.fn(), ensureInteractionBridge: vi.fn(), ensureContinuationService: vi.fn(),
    buildResponder: async () => ({ respond: async () => ({}) }), logger: { info: vi.fn() },
  } as unknown as ChannelsControllerPort;
}
function syntheticListener(group: "webhook" | "openai-api", address: string, bearerRequired: boolean, fail?: Error) {
  const adapterFactory = vi.fn(async () => {
    if (fail !== undefined) throw fail;
    return { url: "http://192.0.2.10:49213", host: address, port: 49213, binding: { address, port: 49213, bearerRequired },
      stop: async () => undefined, baseUrl: "http://192.0.2.10:49213/v1", baseUrls: [], modelsUrl: "", chatCompletionsUrl: "",
      invokeUrl: "", statusBasePath: "", endpoints: [], activeRequestCount: 0, getStatus: () => undefined };
  });
  return { adapterFactory, driver: group === "webhook" ? createWebhookChannelDriver({ adapterFactory }) : createOpenAIApiChannelDriver({ adapterFactory }) };
}

it.each([
  ["webhook", "webhook", "WEBHOOK", false], ["openai-api", "openaiApi", "OPENAI", false],
  ["webhook", "webhook", "WEBHOOK", true], ["openai-api", "openaiApi", "OPENAI", true],
] as const)("starts %s with the effective process bearer (%s / %s, shadowed dotenv=%s)", async (group, prefix, envName, shadowed) => {
  const key = `MONO_AGENT_${envName}_API_KEY`;
  const f = await fixture({ [prefix]: { enabled: true, host: "192.0.2.10", allowNonLoopback: true } }, { durable: true, live: { [key]: "fictional-process-bearer" } });
  if (shadowed) await writeFile(f.dotenvPath, `${key}=fictional-other-bearer\n`, { mode: 0o600 });
  const controller = listenerController(f, shadowed);
  const { driver, adapterFactory } = syntheticListener(group, "192.0.2.10", true);
  const status = await startChannel(controller, driver, "fixture");
  expect(adapterFactory).toHaveBeenCalledWith(expect.objectContaining({ apiKey: "fictional-process-bearer", allowNonLoopback: true }));
  expect(status).toMatchObject({ kind: "running", summary: { listenerAddress: "192.0.2.10:49213", listenerAuth: "bearer-required" } });
  expect(JSON.stringify([status, vi.mocked(controller.logger!.info!).mock.calls])).not.toContain("listenerBinding");
  const projected = loadedListener(controller, group);
  expect(projected.inEffect).toMatchObject({ state: "listening", address: "192.0.2.10", bearerRequired: true, loopback: false });
  if (projected.inEffect.state !== "listening") throw new Error("Binding evidence was lost");
  expect(JSON.stringify(status)).not.toContain(projected.inEffect.start);
});

it("downgrades a fenced loopback name, refuses that card’s non-loopback bind, and leaves the other listener alone", async () => {
  const f = await fixture({ webhook: { enabled: true, host: "192.0.2.10", allowNonLoopback: true },
    openaiApi: { enabled: true, host: "192.0.2.10", allowNonLoopback: true } }, { live: {
    MONO_AGENT_WEBHOOK_API_KEY: "fictional-webhook-bearer", MONO_AGENT_OPENAI_API_KEY: "fictional-api-bearer",
  } });
  const base = listenerController(f, false);
  const controller = { ...base, buildResponder: async (...args: Parameters<ChannelsControllerPort["buildResponder"]>) => {
    if (!hasCredentialFence(f.configPath)) await withCredentialPublication(f.configPath, () => beginCredentialPublication(f.configPath, f.dotenvPath, "webhook"));
    return await base.buildResponder(...args);
  } };
  const webhook = syntheticListener("webhook", "127.0.0.1", true), api = syntheticListener("openai-api", "192.0.2.10", true);
  await expect(startChannel(controller, webhook.driver, "fixture")).resolves.toMatchObject({ kind: "waiting_for_config", reason: expect.stringContaining("Bearer setup is unfinished") });
  expect(webhook.adapterFactory).not.toHaveBeenCalled();
  expect(loadedListener(controller, "webhook").inEffect).toEqual({ state: "refused", reason: "bearer-setup-unfinished" });
  await expect(startChannel(controller, api.driver, "fixture")).resolves.toMatchObject({ kind: "running" });
  await writeFile(f.configPath, JSON.stringify({ ...f.config, webhook: { enabled: true, host: "localhost", allowNonLoopback: true } }));
  await expect(startChannel(controller, webhook.driver, "fixture")).resolves.toMatchObject({ kind: "running" });
  expect(webhook.adapterFactory).toHaveBeenCalledWith(expect.objectContaining({ apiKey: "fictional-webhook-bearer", allowNonLoopback: false }));
  expect(loadedListener(controller, "webhook")).toMatchObject({ loaded: { allowNonLoopback: false }, inEffect: { state: "listening", loopback: true } });
});

it.each(["webhook", "openai-api"] as const)("labels only %s startup policy refusals as Refused", async (group) => {
  const prefix = group === "webhook" ? "webhook" : "openaiApi";
  const f = await fixture({ [prefix]: { enabled: true, host: "192.0.2.10", allowNonLoopback: false } });
  const controller = listenerController(f, false);
  const checked = syntheticListener(group, "192.0.2.10", false);
  const run = (driver = checked.driver) => startChannel(controller, driver, "fixture");
  await run();
  expect(loadedListener(controller, group).inEffect).toEqual({ state: "refused", reason: "non-loopback-disabled" });
  await writeFile(f.configPath, JSON.stringify({ ...f.config, [prefix]: { enabled: true, host: "192.0.2.10", allowNonLoopback: true } }));
  await run();
  expect(loadedListener(controller, group).inEffect).toEqual({ state: "refused", reason: "bearer-required" });
  expect(checked.adapterFactory).not.toHaveBeenCalled();
  await writeFile(f.configPath, JSON.stringify({ ...f.config, [prefix]: { enabled: true } }));
  if (group === "webhook") {
    await run({ ...checked.driver, loadConfig: async () => { throw new WaitingTriggerInputs("Synthetic folder diagnostic"); } } as typeof checked.driver);
    expect(loadedListener(controller, group).inEffect).toEqual({ state: "not-bound", reason: "trigger-inputs" });
  } else {
    const invalid = { ...controller, env: { ...controller.env, MONO_AGENT_OPENAI_API_PORT: "not-a-port" } };
    await startChannel(invalid, checked.driver, "fixture");
    expect(loadedListener(invalid, group).inEffect).toEqual({ state: "not-bound", reason: "config-invalid" });
    await run(syntheticListener(group, "192.0.2.10", false, new OpenAIApiAdapterError("start_failed", "EADDRINUSE: fictional")).driver);
    expect(loadedListener(controller, group).inEffect).toEqual({ state: "not-bound", reason: "bind-failed" });
    await run(syntheticListener(group, "192.0.2.10", false, new OpenAIApiAdapterError("unsafe_host", "Synthetic unexpected bind")).driver);
    expect(loadedListener(controller, group).inEffect).toEqual({ state: "refused", reason: "non-loopback-disabled" });
  }
  await run();
  expect(loadedListener(controller, group).inEffect).toEqual({ state: "unknown" }); // No bearer evidence on the reported external socket.
});

it("requires a durable source for widening but lets an existing shell-authenticated listener retain its bind", async () => {
  const f = await fixture({ webhook: { enabled: true, host: "192.0.2.10", allowNonLoopback: true } }, { durable: true, live: { MONO_AGENT_WEBHOOK_API_KEY: "fictional-live" } });
  const edit = (edits: readonly SettingsV2Edit[]) => f.review({ kind: "edit", basic: [], edits }, ["webhook"]);
  expect(await edit([{ kind: "set", field: "webhook.port", value: 8787 }])).toMatchObject({ kind: "blocked", issues: [{ code: "needs-bearer", field: "webhook.allowNonLoopback" }] });
  const plan = await edit([{ kind: "set", field: "webhook.retentionMs", value: 600_000 }]);
  expect(plan).toMatchObject({ kind: "ready", effects: [{ code: "channel-retention-changed" }] });
  await expect(f.save(plan)).resolves.toMatchObject({ kind: "saved" });
  f.readDurableEnvironment.mockRejectedValue(new Error("Synthetic unreadable dotenv"));
  expect(await edit([{ kind: "set", field: "webhook.port", value: 8787 }])).toMatchObject({ kind: "blocked", issues: [{ code: "durable-env-unavailable", field: "webhook.port" }] });
});

it("holds both exposure permission and local enable while a bearer is pending", async () => {
  const f = await fixture({ webhook: { enabled: false, host: "192.0.2.10" }, openaiApi: { enabled: false } }, { durable: true });
  await writeFile(f.dotenvPath, "MONO_AGENT_WEBHOOK_API_KEY=fictional-durable-bearer\n", { mode: 0o600 });
  f.readCredentialPending.mockResolvedValue(() => "save-not-confirmed" as const);
  expect(await f.review({ kind: "edit", basic: [], edits: [{ kind: "set", field: "webhook.allowNonLoopback", value: true }] }, ["webhook"])).toMatchObject({ kind: "blocked", issues: [{ code: "save-not-confirmed", field: "webhook.allowNonLoopback" }] });
  expect(await f.review({ kind: "edit", basic: [], edits: [{ kind: "set", field: "openaiApi.enabled", value: true }] }, ["openai-api"])).toMatchObject({ kind: "blocked", issues: [{ code: "save-not-confirmed", field: "openaiApi.enabled" }] });
});

it.each(["preview", "save"] as const)("binds changed policy issues without effects at %s", async (phase) => {
  const f = await fixture({ webhook: { enabled: false, host: "192.0.2.10" } }, { durable: true });
  await writeFile(f.dotenvPath, "MONO_AGENT_WEBHOOK_API_KEY=fictional-durable-bearer\n", { mode: 0o600 });
  const review = () => f.review({ kind: "edit", basic: [], edits: [{ kind: "set", field: "webhook.allowNonLoopback", value: true }] }, ["webhook"]);
  if (phase === "preview") {
    f.readCredentialPending.mockResolvedValue(() => "save-not-confirmed" as const).mockResolvedValueOnce(undefined);
    await expect(review()).rejects.toMatchObject({ code: "agent_settings_conflict" });
  } else {
    const ready = await review();
    expect(ready).toMatchObject({ kind: "ready", effects: [] });
    f.readCredentialPending.mockResolvedValue(() => "save-not-confirmed" as const).mockResolvedValueOnce(undefined);
    await expect(f.save(ready)).rejects.toMatchObject({ code: "agent_settings_conflict" });
  }
  expect(await readFile(f.configPath, "utf8")).toBe(f.bytes);
});

it("rechecks the bearer fence at the last widening Save publication boundary", async () => {
  let publishFence: (() => void) | undefined;
  const f = await fixture({ openaiApi: { enabled: false, host: "192.0.2.10", allowNonLoopback: true } }, { durable: true, durableAssert: () => publishFence?.() });
  await writeFile(f.dotenvPath, "MONO_AGENT_OPENAI_API_KEY=fictional-durable-bearer\n", { mode: 0o600 });
  const plan = await f.review({ kind: "edit", basic: [], edits: [{ kind: "set", field: "openaiApi.enabled", value: true }] }, ["openai-api"]);
  expect(plan.kind).toBe("ready");
  const marker = credentialFencePath(f.configPath);
  publishFence = () => { mkdirSync(dirname(marker), { recursive: true, mode: 0o700 }); writeFileSync(marker, "{}"); };
  await expect(f.save(plan)).rejects.toMatchObject({ code: "agent_settings_conflict" });
  expect(hasCredentialFence(f.configPath)).toBe(true);
  expect(await readFile(f.configPath, "utf8")).toBe(f.bytes);
});
