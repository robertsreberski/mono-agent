import { chmod, link, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCronChannelDriver } from "../channels/drivers/cron.js";
import { createWebhookChannelDriver } from "../channels/drivers/webhook.js";
import { captureBackgroundSnapshot, decodeBackgroundSnapshot, encodeBackgroundSnapshot, materializeBackgroundRuntimeInputs } from "../service/background/background-snapshot.js";
import { configCandidateValidator } from "../setup/config-candidate-validation.js";
import { settingsPathTrust } from "../setup/settings-path-trust.js";
import { captureSettingsTriggerInputs } from "../setup/settings-trigger-inputs.js";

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
const json = { runtime: { model: "openai-codex:gpt-6.1-terra" }, context: { identityPath: "IDENTITY.md" } };
const cronMarkdown = "---\nexpression: '* * * * *'\n---\nFictional scheduled prompt.\n";
const webhookMarkdown = "---\npath: /fixture\n---\nFictional endpoint prompt.\n";
const proofKey = Buffer.alloc(32, 0x58);

beforeEach(async () => {
  // Use the real trusted chain, not a platform spoof or a directory under /tmp.
  cwd = await mkdtemp(join(await realpath(process.cwd()), ".trigger-proof-"));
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
  await expect(captureSettingsTriggerInputs({ cwd, env, json: { ...json, cron: { dir: "cron" } } })).rejects.toThrow("folder binding");
  await expect(captureSettingsTriggerInputs({ cwd, env: { ...env, MONO_AGENT_WEBHOOK_DIR: "webhook" }, json })).rejects.toThrow("folder binding");
  await mkdir(join(cwd, "webhook"));
  expect(proof.assertCurrent).toThrow("folder binding");
});

it.each([
  ["member count", 33, 1, "32 members"],
  ["file bytes", 1, 65_537, "64 KiB"],
  ["aggregate bytes", 17, 65_536, "1 MiB"],
] as const)("refuses excess %s before opening any member", async (_, count, size, reason) => {
  const dir = join(cwd, "cron");
  await mkdir(dir);
  for (let i = 0; i < count; i++) await writeFile(join(dir, `${i}.md`), Buffer.alloc(size));
  trap.block = true;
  await expect(settingsPathTrust().markdownFolder(dir, true)).rejects.toThrow(reason);
  expect(trap.reads).toEqual([]);
});

it.each(["link", "directory", "hardlink", "writable"] as const)("refuses a %s Markdown member without opening it", async (kind) => {
  const dir = join(cwd, "cron");
  await mkdir(dir);
  const member = join(dir, "unsafe.md");
  const source = join(cwd, "other.md");
  await writeFile(source, cronMarkdown);
  if (kind === "link") await symlink(source, member);
  if (kind === "directory") await mkdir(member);
  if (kind === "hardlink") await link(source, member);
  if (kind === "writable") { await writeFile(member, cronMarkdown); await chmod(member, 0o662); }
  trap.block = true;
  await expect(settingsPathTrust().markdownFolder(dir, false)).rejects.toThrow("regular files");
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
    const input = { cwd, env, configPath: runtime.configPath, privateRuntimePaths: runtime.privateRuntimePaths };
    expect(await createCronChannelDriver().loadConfig(input)).toMatchObject({ jobs: [{ id: "fixture", prompt: "Fictional scheduled prompt." }] });
    expect(await createWebhookChannelDriver().loadConfig(input)).toMatchObject({ endpoints: [{ path: "/fixture", prompt: "Fictional endpoint prompt." }] });
    expect(trap.reads).toEqual([]);
    expect(JSON.stringify(snapshot)).not.toContain("Fictional endpoint prompt");
  } finally { await runtime.dispose(); }
});

it("refuses Markdown member drift at boot and never upgrades a proof-less snapshot by inference", async () => {
  await mkdir(join(cwd, "webhook"));
  await writeFile(join(cwd, "webhook", "fixture.md"), webhookMarkdown);
  const snapshot = await captureBackgroundSnapshot({ cwd, env, configPath, proofKey });
  const { triggerInputsFingerprint: _omit, ...old } = snapshot;
  const materialize = (value: typeof snapshot) => materializeBackgroundRuntimeInputs({ cwd, env, snapshot: value, proofKey, runtimeRoot: join(cwd, "frozen") });
  await expect(materialize(decodeBackgroundSnapshot(encodeBackgroundSnapshot(old)))).rejects.toThrow("Run `mono-agent restart`");
  await writeFile(join(cwd, "webhook", "fixture.md"), webhookMarkdown.replace("prompt", "replacement"));
  await expect(materialize(snapshot)).rejects.toThrow("approved snapshot changed");
});
