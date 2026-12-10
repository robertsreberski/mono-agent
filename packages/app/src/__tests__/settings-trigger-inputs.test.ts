import { startChannel } from "../host/app-controller-channels.js";
import * as channelResolution from "../channels/channels.js";
import "./settings-probe-recorder.js";
import { listTraceSources } from "@mono-agent/observability";
import { backgroundSnapshotFromMetadata as parseWithOldRunner } from "./fixtures/background-snapshot-v030-parser.js";
import { startMonoAgentApp } from "../host/app.js";
import { validateMonoAgentFolder } from "../doctor/doctor.js";
import { ensureStartable } from "../service/start-preflight.js";
import { trustedTestScratch } from "./trusted-test-scratch.js";
import { chmod, link, mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCronChannelDriver } from "../channels/drivers/cron.js";
import { createWebhookChannelDriver } from "../channels/drivers/webhook.js";
import { backgroundSnapshotForMetadata, captureBackgroundSnapshot, decodeBackgroundSnapshot, encodeBackgroundSnapshot, materializeBackgroundRuntimeInputs } from "../service/background/background-snapshot.js";
import { configCandidateValidator } from "../setup/config-candidate-validation.js";
import { settingsPathTrust } from "../setup/settings-path-trust.js";
import { captureSettingsTriggerInputs } from "../setup/settings-trigger-inputs.js";

// The app readiness fixture uses the real private locks with synthetic OS
// identity evidence; no launchd, process-list or boot-session probes.
vi.mock("@mono-agent/conversation/process-incarnation", async (original) => ({
  ...await original<typeof import("@mono-agent/conversation/process-incarnation")>(),
  currentProcessIncarnation: async (schema = "mono-agent.process-incarnation.v1") => ({ schema, bootSessionId: "fixture-boot", processStartId: "fixture-start" }),
  isSameProcessIncarnation: async (pid: number) => pid === process.pid,
}));

const trap = vi.hoisted(() => ({ reads: [] as string[], block: false }));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  const record = (path: unknown, syscall: string) => {
    if (typeof path !== "string" || !path.toLowerCase().endsWith(".md") || !/(?:cron|webhook)\//u.test(path)) return;
    trap.reads.push(syscall);
    if (trap.block) throw new Error("Unverified Markdown reopen");
  };
  return { ...actual, open: (...args: Parameters<typeof actual.open>) => {
    record(args[0], "open"); return actual.open(...args);
  }, readFile: (...args: Parameters<typeof actual.readFile>) => {
    record(args[0], "readFile"); return actual.readFile(...args);
  } };
});

let cwd: string;
let configPath: string;
const env = { PATH: "/usr/bin:/bin" };
const json = { sandbox: { mode: "off" }, runtime: { model: "openai-codex:gpt-6.1-terra" }, context: { identityPath: "IDENTITY.md" } };
const cronMarkdown = "---\nexpression: '* * * * *'\n---\nFictional scheduled prompt.\n";
const webhookMarkdown = "---\npath: /fixture\n---\nFictional endpoint prompt.\n";
const proofKey = Buffer.alloc(32, 0x58);

beforeEach(async () => {
  // Use the real trusted chain, not a platform spoof or a directory under /tmp.
  cwd = trustedTestScratch(".trigger-proof-");
  configPath = join(cwd, "mono-agent.config.json");
  await writeFile(configPath, JSON.stringify(json));
  await writeFile(join(cwd, "IDENTITY.md"), "# Fictional identity\n");
});
afterEach(async () => {
  trap.reads.length = 0;
  trap.block = false;
  await rm(cwd, { force: true, recursive: true });
});

it("attests missing implicit defaults but refuses explicit missing paths in JSON or env", async () => {
  const proof = await captureSettingsTriggerInputs({ cwd, env, json });
  expect(proof.configs.cron.jobs).toEqual([]);
  expect(proof.configs.webhook.endpoints).toMatchObject([{ path: "/webhook/invoke" }]);
  await expect(captureSettingsTriggerInputs({ cwd, env, json: { ...json, cron: { dir: "cron" } } })).rejects.toThrow(/folder (binding|is missing)/u);
  await expect(captureSettingsTriggerInputs({ cwd, env: { ...env, MONO_AGENT_WEBHOOK_DIR: "webhook" }, json })).rejects.toThrow(/folder (binding|is missing)/u);
  await mkdir(join(cwd, "webhook"));
  expect(proof.assertCurrent).toThrow("folder binding");
});

it.each([
  ["member count", 65, 1, "64 regular Markdown files"],
  ["file bytes", 1, 65_537, "64 KiB"],
  ["aggregate bytes", 17, 65_536, "1 MiB"],
] as const)("refuses excess %s before opening any member", async (_, count, size, reason) => {
  const dir = join(cwd, "cron");
  await mkdir(dir);
  for (let i = 0; i < count; i++) await writeFile(join(dir, `${i}.md`), Buffer.alloc(size));
  trap.block = true;
  await expect(settingsPathTrust().markdownFolder(dir, true, 64)).rejects.toThrow(reason);
  expect(trap.reads).toEqual([]);
});

it.each(["hardlink", "writable"] as const)("refuses a %s Markdown member without opening it", async (kind) => {
  const dir = join(cwd, "cron");
  await mkdir(dir);
  const member = join(dir, "unsafe.md");
  const source = join(cwd, "other.md");
  await writeFile(source, cronMarkdown);
  if (kind === "hardlink") await link(source, member);
  if (kind === "writable") { await writeFile(member, cronMarkdown); await chmod(member, 0o662); }
  trap.block = true;
  await expect(settingsPathTrust().markdownFolder(dir, false, 64)).rejects.toThrow(kind === "hardlink" ? "no hard links" : "chmod go-w");
  expect(trap.reads).toEqual([]);
});

it("parses sorted default members once, ignoring non-Markdown siblings and nesting", async () => {
  await mkdir(join(cwd, "cron", "nested"), { recursive: true });
  await writeFile(join(cwd, "cron", "z.md"), cronMarkdown);
  await writeFile(join(cwd, "cron", "a.MD"), cronMarkdown);
  await writeFile(join(cwd, "cron", "nested", "ignored.md"), "Invalid fixture");
  await symlink("missing", join(cwd, "cron", "ignored.txt"));
  const proof = await captureSettingsTriggerInputs({ cwd, env, json });
  expect(proof.configs.cron.jobs.map((job) => job.id)).toEqual(["a", "z"]);
  expect(trap.reads).toEqual(["open", "open"]);
  await rename(join(cwd, "cron", "z.md"), join(cwd, "cron", "b.md"));
  expect(proof.assertCurrent).toThrow("folder binding");
});

it("hashes effective Webhook endpoints even with identical config JSON and manifests", async () => {
  const check = (mode: string) => configCandidateValidator({ cwd, env: { ...env, MONO_AGENT_WEBHOOK_DEFAULT_MODE: mode }, configPath }, async () => "Fixture", true)(json, configPath);
  const sync = await check("sync");
  const asyncMode = await check("async");
  expect(sync.triggers.configs.webhook.endpoints[0]?.mode).toBe("sync");
  expect(asyncMode.triggers.configs.webhook.endpoints[0]?.mode).toBe("async");
  expect(sync.evidence).not.toEqual(asyncMode.evidence);
});

it("uses frozen verified rows after materialization, without reopening Markdown at worker load", async () => {
  for (const [kind, markdown] of [["cron", cronMarkdown], ["webhook", webhookMarkdown]] as const) {
    await mkdir(join(cwd, kind));
    await writeFile(join(cwd, kind, "fixture.md"), markdown);
  }
  const snapshot = await captureBackgroundSnapshot({ cwd, env, configPath, proofKey });
  const runtime = await materializeBackgroundRuntimeInputs({ cwd, env, snapshot, proofKey, runtimeRoot: join(cwd, "frozen") });
  try {
    await rm(join(cwd, "cron"), { recursive: true, force: true });
    await writeFile(join(cwd, "webhook", "fixture.md"), "Unapproved replacement");
    trap.reads.length = 0;
    trap.block = true;
    const input = { cwd, env, configPath: runtime.configPath, privateRuntimePaths: runtime.privateRuntimePaths, triggerConfigs: runtime.triggerConfigs };
    expect(await createCronChannelDriver().loadConfig(input)).toMatchObject({ jobs: [{ id: "fixture", prompt: "Fictional scheduled prompt." }] });
    expect(await createWebhookChannelDriver().loadConfig(input)).toMatchObject({ endpoints: [{ path: "/fixture", prompt: "Fictional endpoint prompt." }] });
    expect(trap.reads).toEqual([]);
    expect(JSON.stringify(snapshot)).not.toContain("Fictional endpoint prompt");
  } finally { await runtime.dispose(); }
});

it("accepts legacy boot and isolates Markdown drift to the affected trigger on approved boot", async () => {
  await mkdir(join(cwd, "webhook"));
  await writeFile(join(cwd, "webhook", "fixture.md"), webhookMarkdown);
  const snapshot = await captureBackgroundSnapshot({ cwd, env, configPath, proofKey });
  const { triggerInputsFingerprint: _omit, ...old } = snapshot;
  const materialize = (value: typeof snapshot) => materializeBackgroundRuntimeInputs({ cwd, env, snapshot: value, proofKey, runtimeRoot: join(cwd, "frozen") });
  await writeFile(join(cwd, "webhook", "fixture.md"), webhookMarkdown.replace("prompt", "replacement"));
  const legacy = await materialize(decodeBackgroundSnapshot(encodeBackgroundSnapshot(old)));
  try {
    expect(legacy.triggerConfigs.webhook).toMatchObject({ endpoints: [{ prompt: "Fictional endpoint replacement." }] });
    expect(legacy.observedSnapshot.triggerInputsFingerprint).toBeDefined();
  } finally { await legacy.dispose(); }
  const approved = await materialize(snapshot);
  try {
    expect(approved.triggerConfigs.cron).toMatchObject({ jobs: [] });
    expect(approved.triggerConfigs.webhook).toMatchObject({ message: expect.stringContaining("Folder inputs changed since approval") });
    expect(approved.observedSnapshot.triggerInputsRefused).toBe(true);
  } finally { await approved.dispose(); }
});


it.each([
  ["symlinked README", "cron", "disabled"],
  ["directory with Markdown name", "webhook", "disabled"],
  ["group-writable member", "cron", "waiting"],
  ["40 regular jobs", "cron", "ok"],
  ["disabled trigger with missing explicit folder", "webhook", "disabled"],
  ["regular file named cron", "cron", "waiting"],
  ["bad syntax", "cron", "waiting"],
] as const)("keeps startup available on upgrade with %s", async (scenario, kind, expected) => {
  const folder = join(cwd, kind);
  if (scenario === "regular file named cron") await writeFile(folder, "Not a directory.");
  else if (scenario === "disabled trigger with missing explicit folder") {
    await writeFile(configPath, JSON.stringify({ ...json, webhook: { enabled: false, dir: "missing" } }));
  } else {
    await mkdir(folder);
    if (scenario === "symlinked README") await symlink("../IDENTITY.md", join(folder, "README.md"));
    if (scenario === "directory with Markdown name") await mkdir(join(folder, "notes.md"));
    if (scenario === "group-writable member") {
      await writeFile(join(folder, "job.md"), cronMarkdown);
      await chmod(join(folder, "job.md"), 0o664);
    }
    if (scenario === "40 regular jobs") for (let n = 0; n < 40; n++) await writeFile(join(folder, `job-${n}.md`), cronMarkdown);
    if (scenario === "bad syntax") await writeFile(join(folder, "job.md"), "---\nnotify: true\n---\nThis content must remain private.\n");
  }
  vi.spyOn(channelResolution, "resolveChannelDrivers").mockImplementation(async () => channelResolution.defaultChannelDrivers());
  expect(await ensureStartable({ configPath }, env, { cwd, configPath, verifiedRuntimeProvenanceDetail: "Fixture" })).toEqual({ ok: true });
  const report = await validateMonoAgentFolder({ cwd, configPath, env, builtInChannelsOnly: true, liveness: false,
    allowFilesystemWrites: false, subprocessProbes: false, verifiedRuntimeProvenanceDetail: "Fixture" });
  const section = report.sections.find(({ id }) => id === `channel:${kind}`);
  expect(section?.status).toBe(expected);
  if (scenario === "group-writable member") expect(section?.details.join(" ")).toContain("chmod go-w");
  if (scenario === "bad syntax") {
    expect(section?.details.join(" ")).toContain("job.md: Cron job markdown requires an `expression`");
    expect(JSON.stringify(section)).not.toContain("This content must remain private");
  }
  const snapshot = await captureBackgroundSnapshot({ cwd, env, configPath, proofKey });
  const refused = expected === "waiting" || scenario === "disabled trigger with missing explicit folder";
  expect(snapshot.triggerInputsRefused === true).toBe(refused);
  const runtime = await materializeBackgroundRuntimeInputs({ cwd, env, snapshot, proofKey, runtimeRoot: join(cwd, "frozen") });
  try { expect(runtime.triggerConfigs[kind] instanceof Error).toBe(expected === "waiting"); }
  finally { await runtime.dispose(); }
});

it("attests skipped Markdown membership without following broken links or directories", async () => {
  const dir = join(cwd, "cron");
  await mkdir(dir);
  await symlink("does-not-exist", join(dir, "README.md"));
  await mkdir(join(dir, "directory.md"));
  trap.block = true;
  const older = await settingsPathTrust().markdownFolder(dir, true, 64);
  expect(older.files).toEqual([]);
  await rename(join(dir, "README.md"), join(dir, "MOVED.md"));
  expect(older.assertCurrent).toThrow("folder binding");
  const newer = await settingsPathTrust().markdownFolder(dir, true, 64);
  expect(newer.evidence).not.toEqual(older.evidence);
  expect(trap.reads).toEqual([]);
});

it("reaches ready on the legacy cutover snapshot and emits metadata the original reader accepts", async () => {
  const old = backgroundSnapshotForMetadata(await captureBackgroundSnapshot({ cwd, env, configPath, proofKey }));
  await mkdir(join(cwd, "cron"));
  await writeFile(join(cwd, "cron", "fixture.md"), cronMarkdown);
  const runtime = await materializeBackgroundRuntimeInputs({ cwd, env, snapshot: decodeBackgroundSnapshot(encodeBackgroundSnapshot(old)),
    proofKey, runtimeRoot: join(cwd, "frozen") });
  let app: Awaited<ReturnType<typeof startMonoAgentApp>> | undefined;
  try {
    app = await startMonoAgentApp({ cwd, env, configPath, configReadPath: runtime.configPath, privateRuntimePaths: runtime.privateRuntimePaths,
      triggerConfigs: runtime.triggerConfigs, backgroundSnapshot: runtime.observedSnapshot, drivers: [] });
    const trace = app.traceabilityStatus;
    if (trace.kind !== "running") throw new Error("Expected the fixture worker to register a trace.");
    const { sources } = await listTraceSources({ registryDir: trace.registryDir });
    const source = sources.find(({ sourceId }) => sourceId === trace.sourceId);
    expect(source?.metadata?.lifecycle).toMatchObject({ startupCompleted: true });
    expect(parseWithOldRunner(source?.metadata)).toEqual(old);
    expect(source?.metadata?.backgroundSnapshot).not.toHaveProperty("triggerInputsFingerprint");
    expect(runtime.observedSnapshot.triggerInputsFingerprint).toBeDefined();
  } finally { await app?.stop(); await runtime.dispose(); }
});


it("does not mistake unsafe members of a disabled explicit folder for a missing binding", async () => {
  const dir = join(cwd, "hooks");
  await mkdir(dir);
  const member = join(dir, "fixture.md");
  await writeFile(member, webhookMarkdown);
  await chmod(member, 0o664);
  await writeFile(configPath, JSON.stringify({ ...json, webhook: { enabled: false, dir: "hooks" } }));
  const report = await validateMonoAgentFolder({ cwd, configPath, env, builtInChannelsOnly: true, liveness: false,
    allowFilesystemWrites: false, subprocessProbes: false, verifiedRuntimeProvenanceDetail: "Fixture" });
  expect(report.structurallyValid).toBe(true);
  expect(report.sections.find(({ id }) => id === "channel:webhook")).toMatchObject({ status: "waiting", details: [expect.stringContaining("chmod go-w")] });
});


it.each([
  ["Cron inline duplicate", "cron", 'Duplicate cron job id "fixture"'],
  ["Webhook inline duplicate", "webhook", 'Duplicate webhook endpoint name "fixture"'],
  ["Webhook env error", "webhook", "MONO_AGENT_WEBHOOK_ENDPOINTS_JSON must contain valid JSON."],
  ["Markdown parser error", "cron", "Trigger inputs need attention. Run mono-agent validate in the agent folder."],
] as const)("keeps only folder diagnostics private in console status (%s)", async (scenario, kind, expected) => {
  await mkdir(join(cwd, kind));
  const warn = vi.fn();
  const env = scenario === "Webhook env error" ? { MONO_AGENT_WEBHOOK_ENDPOINTS_JSON: "{not-json" } : {};
  if (scenario === "Cron inline duplicate") {
    const row = { id: "fixture", expression: "* * * * *", prompt: "Fictional inline prompt." };
    await writeFile(configPath, JSON.stringify({ ...json, cron: { jobs: [row, row] } }));
  } else if (scenario === "Webhook inline duplicate") {
    await writeFile(configPath, JSON.stringify({ ...json, webhook: { endpoints: [{ name: "fixture", path: "/one" }, { name: "fixture", path: "/two" }] } }));
  }
  await writeFile(join(cwd, kind, "folder-source.md"), scenario === "Markdown parser error" ? "Fictional invalid job." : kind === "cron" ? cronMarkdown : webhookMarkdown);
  const port = {
    cwd, env, configReadPath: configPath, channelStartGenerations: new Map(), statuses: new Map(), logger: { warn },
    setStatus: (_id: string, value: unknown) => value,
  } as unknown as Parameters<typeof startChannel>[0];
  const driver = kind === "cron" ? createCronChannelDriver() : createWebhookChannelDriver();
  const status = await startChannel(port, driver, "Fixture");
  expect(status).toMatchObject({ kind: "waiting_for_config", reason: expect.stringContaining(expected) });
  expect(JSON.stringify(status)).not.toContain("folder-source.md");
  if (scenario === "Markdown parser error") expect(warn).toHaveBeenCalledWith(expect.stringContaining("folder-source.md"));
  else expect(warn).not.toHaveBeenCalled();
});
