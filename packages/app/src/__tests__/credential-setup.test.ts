import { inspectCredentialReconciliation } from "../setup/channel-credential-reconciliation.js";
import "./settings-probe-recorder.js";
import { resolveCredentialEnvironmentName } from "../setup/credential-names.js";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createCredentialSetupService } from "../setup/credential-setup.js";
import { mergeSecretEnvFile } from "../setup/secret-env.js";
import * as fences from "../setup/channel-credential-fence.js";
import { runReconcileCredentials } from "../cli/commands/cli-reconcile-credentials-command.js";
const roots: string[] = [];
const plantedValue = ["fictional", "credential", "alpha"].join("-");
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
async function fixture(extra = {}) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "credential-setup-"))); roots.push(cwd);
  const configPath = join(cwd, "mono-agent.config.json"), dotenvPath = join(cwd, ".env");
  await writeFile(configPath, JSON.stringify({ runtime: { model: "openai-codex:gpt-6.1-terra" }, context: { identityPath: "IDENTITY.md" }, tools: { allowedTools: ["Read"], disallowedTools: ["Bash"] }, ...extra }));
  await writeFile(join(cwd, "IDENTITY.md"), "# Fictional agent\n");
  return { cwd, configPath, dotenvPath, env: {} };
}
it.each(["telegram", "slack", "openai-api", "webhook"] as const)("saves %s write-only credentials, owner-only dotenv and guarded config without mutating running env", async (card) => {
  const f = await fixture(card === "openai-api" || card === "webhook" ? {} : { [card]: { enabled: true } }); const log = vi.spyOn(console, "info");
  const service = createCredentialSetupService(f); const before = await service.read();
  const fields = card === "telegram" ? { bot: plantedValue, allowedIds: "123,-456" } : card === "slack" ? { bot: plantedValue, app: `${plantedValue}-app`, allowedIds: "C123" } : { bearer: plantedValue };
  const result = await service.save({ card, process: before.process, fence: before.fence, confirmed: true, fields, ...(card === "openai-api" || card === "webhook" ? { mode: "tokens-only" as const } : {}) });
  expect(result.outcome).toBe("saved");
  expect((await stat(f.dotenvPath)).mode & 0o777).toBe(0o600);
  expect(await readFile(f.dotenvPath, "utf8")).toContain(plantedValue);
  const json = await readFile(f.configPath, "utf8");
  expect(json).not.toContain(plantedValue); expect(json).toContain('"Read"'); expect(f.env).toEqual({});
  const after = await service.read(); expect(JSON.stringify([result, after, log.mock.calls])).not.toContain(plantedValue);
  expect(after.cards.find((c) => c.id === card)).toMatchObject({ configReady: card === "telegram" || card === "slack", configPending: false, fields: card === "slack" ? [{ state: "set" }, { state: "set" }] : [{ state: "set" }] });
  expect(after.fence).not.toBe(before.fence);
  log.mockRestore();
});
it("rejects stale fences/process identity and racing replacements without overwriting the other writer", async () => {
  const f = await fixture(); const service = createCredentialSetupService(f); const before = await service.read();
  await writeFile(f.dotenvPath, "# external editor\n", { mode: 0o600 });
  const request = { card: "openai-api" as const, mode: "tokens-only" as const, process: before.process, fence: before.fence, confirmed: true as const, fields: { bearer: plantedValue } };
  await expect(service.save(request)).rejects.toMatchObject({ code: "credential_conflict" });
  const now = await service.read();
  await expect(service.save({ ...request, fence: now.fence, process: { ...now.process, startedAt: "2020-01-01T00:00:00.000Z" } })).rejects.toMatchObject({ code: "credential_conflict" });
  const racing = createCredentialSetupService(f, { merge: async (path, values, options) => {
    if (!options?.dryRun) await writeFile(path, "# another writer won\n", { mode: 0o600 });
    return mergeSecretEnvFile(path, values, options);
  } });
  const view = await racing.read();
  await expect(racing.save({ ...request, process: view.process, fence: view.fence })).rejects.toMatchObject({ code: "credential_outcome_unknown" });
  expect(await readFile(f.dotenvPath, "utf8")).toBe("# another writer won\n");
});
it("retains only nonsecret pending intent and retries config from fresh durable prerequisites without writing credentials again", async () => {
  const f = await fixture({ telegram: { enabled: true, allowedChatIds: ["100"] } }); const merge = vi.fn(mergeSecretEnvFile); let blocked = true;
  const { writeSettingsJson } = await import("@mono-agent/contracts");
  const service = createCredentialSetupService(f, { merge, writeConfig: async (input) => { if (blocked) throw new Error(plantedValue); return writeSettingsJson(input); } });
  const view = await service.read();
  const base = { card: "telegram" as const, process: view.process, fence: view.fence, confirmed: true as const };
  expect(await service.save({ ...base, fields: { bot: plantedValue, allowedIds: "123" } })).toMatchObject({ outcome: "saved-config-pending" });
  expect(merge).toHaveBeenCalledTimes(2); blocked = false;
  const after = await service.read(); expect(after.cards[0]?.configPending).toBe(true);
  expect(await service.retry({ ...base, fence: after.fence })).toMatchObject({ outcome: "saved" });
  expect(merge).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(await service.read())).not.toContain(plantedValue);
  const reloaded = await createCredentialSetupService(f).read(); expect(reloaded.cards[0]).toMatchObject({ configPending: false, configReady: true });
});
it("unknown dotenv outcomes are distinct, sanitized and never create replayable config intent", async () => {
  const f = await fixture(); const service = createCredentialSetupService(f, { merge: async (path, values, options) => { const result = await mergeSecretEnvFile(path, values, options); if (!options?.dryRun) throw new Error(plantedValue); return result; } });
  const view = await service.read(), base = { card: "openai-api" as const, mode: "tokens-only" as const, process: view.process, fence: view.fence, confirmed: true as const };
  await expect(service.save({ ...base, fields: { bearer: plantedValue } })).rejects.toMatchObject({ code: "credential_outcome_unknown", message: "credential_outcome_unknown" });
  const after = await service.read(); expect(after.cards[2]).toMatchObject({ configReady: false, configPending: true, fields: [{ state: "set" }] });
  const { mode: _mode, ...retry } = base;
  await expect(service.retry({ ...retry, fence: after.fence })).rejects.toMatchObject({ code: "credential_unavailable" });
});
it("prevalidates allowlists, missing fields and inline/shadowed settings before dotenv saving", async () => {
  const f = await fixture(); const service = createCredentialSetupService(f); const view = await service.read();
  for (const [card, fields] of [["telegram", { bot: plantedValue }], ["telegram", { bot: plantedValue, allowedIds: "everyone" }], ["slack", { bot: plantedValue, allowedIds: "C123" }]] as const) await expect(service.save({ card, fields, process: view.process, fence: view.fence, confirmed: true })).rejects.toThrow();
  await expect(readFile(f.dotenvPath)).rejects.toMatchObject({ code: "ENOENT" });
  const unavailable = await createCredentialSetupService({ cwd: f.cwd, configPath: f.configPath, env: {} }).read();
  expect(unavailable.cards.every((card) => card.reason === "no-reloadable-source" && !card.available)).toBe(true);
  const shadowed = await createCredentialSetupService({ ...f, env: { MONO_AGENT_OPENAI_API_KEY: plantedValue } }).read(); expect(shadowed.cards[2]?.reason).toBe("env-shadowed");
  const inline = await fixture({ telegram: { botToken: plantedValue } }); expect((await createCredentialSetupService(inline).read()).cards[0]?.reason).toBe("prerequisites");
});

it("shares credential defaults, preserves custom names and rejects reserved operational destinations", () => {
  expect(resolveCredentialEnvironmentName("embeddings")).toBe("MONO_AGENT_MEMORY_EMBEDDINGS_API_KEY");
  expect(resolveCredentialEnvironmentName("parallel")).toBe("PARALLEL_API_KEY");
  expect(resolveCredentialEnvironmentName("embeddings", "CUSTOM_EMBEDDING_AUTH")).toBe("CUSTOM_EMBEDDING_AUTH");
  for (const name of ["PATH", "HOME", "NODE_OPTIONS", "LD_PRELOAD", "MONO_AGENT_TUI_API_KEY", "MONO_AGENT_MANAGED_WORKER", "XDG_RUNTIME_DIR"]) expect(() => resolveCredentialEnvironmentName("embeddings", name)).toThrow();
});

it("replaces only the submitted credential, preserves comments/unrelated values, and refuses credential text in nonsecret config", async () => {
  const f = await fixture({ slack: { enabled: true, allowedChannelIds: ["C123"], botToken: undefined } });
  await writeFile(f.dotenvPath, "# Preserve comment\nUNRELATED_SETTING=fictional\nMONO_AGENT_OPENAI_API_KEY=old-fictional-value\n", { mode: 0o600 });
  const service = createCredentialSetupService(f), before = await service.read();
  const request = { card: "openai-api" as const, mode: "tokens-only" as const, process: before.process, fence: before.fence, confirmed: true as const, fields: { bearer: plantedValue } };
  expect(await service.save(request)).toMatchObject({ outcome: "saved" });
  const saved = await readFile(f.dotenvPath, "utf8"); expect(saved).toContain("# Preserve comment\nUNRELATED_SETTING=fictional\n"); expect(saved).not.toContain("old-fictional-value");
  await expect(service.save(request)).rejects.toMatchObject({ code: "credential_conflict" });
  const current = await service.read();
  await expect(service.save({ card: "slack", process: current.process, fence: current.fence, confirmed: true, fields: { bot: "C123", app: plantedValue, allowedIds: "C123" } })).rejects.toMatchObject({ code: "credential_invalid" });
  expect(await readFile(f.dotenvPath, "utf8")).toBe(saved);
});

it.each(["no-reloadable-source", "env-shadowed", "prerequisites"] as const)("refuses %s at save time before any dotenv write", async (reason) => {
  const f = await fixture(reason === "prerequisites" ? { openaiApi: { apiKey: plantedValue } } : {});
  const merge = vi.fn(mergeSecretEnvFile);
  const service = createCredentialSetupService({ cwd: f.cwd, configPath: f.configPath, env: reason === "env-shadowed" ? { MONO_AGENT_OPENAI_API_KEY: plantedValue } : {}, ...(reason === "no-reloadable-source" ? {} : { dotenvPath: f.dotenvPath }) }, { merge });
  const view = await service.read(); expect(view.cards[2]).toMatchObject({ available: false, reason });
  await expect(service.save({ card: "openai-api", process: view.process, fence: view.fence, confirmed: true, fields: { bearer: plantedValue } })).rejects.toMatchObject({ code: "credential_unavailable" });
  expect(merge).not.toHaveBeenCalled(); await expect(readFile(f.dotenvPath)).rejects.toMatchObject({ code: "ENOENT" });
});
it.each(["telegram", "slack"] as const)("respects existing explicit %s allow-all without setting or clearing it", async (card) => {
  const flag = card === "telegram" ? "allowAllChats" : "allowAllChannels";
  const f = await fixture({ [card]: { enabled: true, [flag]: true } });
  const service = createCredentialSetupService(f); const view = await service.read();
  expect(view.cards.find((item) => item.id === card)).toMatchObject({ available: true, configReady: true });
  expect(await service.save({ card, process: view.process, fence: view.fence, confirmed: true, fields: card === "telegram" ? { bot: plantedValue } : { bot: plantedValue, app: `${plantedValue}-app` } })).toMatchObject({ outcome: "saved" });
  const json = JSON.parse(await readFile(f.configPath, "utf8")); expect(json[card]).toEqual({ enabled: true, [flag]: true });
});
it.each([
  ["telegram", { MONO_AGENT_TELEGRAM_ALLOWED_CHAT_IDS: "123" }],
  ["slack", { MONO_AGENT_SLACK_ALLOW_ALL_CHANNELS: "true" }],
  ["openai-api", { MONO_AGENT_OPENAI_API_ENABLED: "false" }],
] as const)("allows %s entry under noncredential environment overrides without changing those settings", async (card, env) => {
  const f = await fixture(card === "openai-api" ? {} : { [card]: { enabled: true } }); const service = createCredentialSetupService({ ...f, env }); const view = await service.read();
  expect(view.cards.find((item) => item.id === card)).toMatchObject({ available: true, reason: "ready", environmentOverrides: true });
  const fields = card === "telegram" ? { bot: plantedValue, allowedIds: "456" } : card === "slack" ? { bot: plantedValue, app: `${plantedValue}-app` } : { bearer: plantedValue };
  expect(await service.save({ card, process: view.process, fence: view.fence, confirmed: true, fields, ...(card === "openai-api" ? { mode: "tokens-only" as const } : {}) })).toMatchObject({ outcome: "saved" });
  const json = JSON.parse(await readFile(f.configPath, "utf8"));
  if (card === "telegram") expect(json.telegram).toEqual({ enabled: true });
  if (card === "slack") expect(json.slack).toEqual({ enabled: true });
  if (card === "openai-api") expect(json.openaiApi).toBeUndefined();
  expect(await readFile(f.dotenvPath, "utf8")).toContain(plantedValue);
});
it.each(["telegram", "slack"] as const)("checks %s allowlist syntax/count boundaries and never synthesizes allow-all", async (card) => {
  const f = await fixture({ [card]: { enabled: true } }); const service = createCredentialSetupService(f); const view = await service.read();
  const fields = card === "telegram" ? { bot: plantedValue } : { bot: plantedValue, app: `${plantedValue}-app` };
  const base = { card, process: view.process, fence: view.fence, confirmed: true as const };
  for (const ids of [undefined, card === "telegram" ? "12x" : "C-123", Array.from({ length: 101 }, (_, i) => card === "telegram" ? String(i + 1) : `C${i}`).join(",")]) await expect(service.save({ ...base, fields: { ...fields, ...(ids === undefined ? {} : { allowedIds: ids }) } })).rejects.toMatchObject({ code: "credential_invalid" });
  await expect(readFile(f.dotenvPath)).rejects.toMatchObject({ code: "ENOENT" });
  const ids = Array.from({ length: 100 }, (_, i) => card === "telegram" ? String(-i) : `C${i}`).join(",");
  expect(await service.save({ ...base, fields: { ...fields, allowedIds: ids } })).toMatchObject({ outcome: "saved" });
  const json = JSON.parse(await readFile(f.configPath, "utf8")); expect(json[card][card === "telegram" ? "allowedChatIds" : "allowedChannelIds"]).toHaveLength(100); expect(json[card][card === "telegram" ? "allowAllChats" : "allowAllChannels"]).toBeUndefined();
});
it("compares whole allowlist tokens, not credential substrings", async () => {
  const f = await fixture({ telegram: { enabled: true } }); const service = createCredentialSetupService(f); const view = await service.read();
  expect(await service.save({ card: "telegram", process: view.process, fence: view.fence, confirmed: true, fields: { bot: "123", allowedIds: "1234,-1235" } })).toMatchObject({ outcome: "saved" });
  const after = await service.read();
  await expect(service.save({ card: "telegram", process: after.process, fence: after.fence, confirmed: true, fields: { bot: plantedValue, allowedIds: "123" } })).rejects.toMatchObject({ code: "credential_invalid" });
});
it("refuses config-only retry without a pending intent", async () => {
  const f = await fixture(), merge = vi.fn(mergeSecretEnvFile), service = createCredentialSetupService(f, { merge }); const view = await service.read();
  await expect(service.retry({ card: "telegram", process: view.process, fence: view.fence, confirmed: true })).rejects.toMatchObject({ code: "credential_unavailable" }); expect(merge).not.toHaveBeenCalled();
});
it.each(["webhook", "openai-api"] as const)("fences an interrupted %s bearer write and reconciles without changing config or replaying secrets", async (card) => {
  const f = await fixture(), original = await readFile(f.configPath, "utf8");
  const merge = vi.fn(async (...args: Parameters<typeof mergeSecretEnvFile>) => {
    if (!args[2]?.dryRun) expect(fences.hasCredentialFence(f.configPath)).toBe(true);
    const result = await mergeSecretEnvFile(...args);
    if (!args[2]?.dryRun) throw new Error(plantedValue);
    return result;
  });
  const writeConfig = vi.fn(() => { throw new Error("Credential-only writes never write config"); });
  const service = createCredentialSetupService(f, { merge, writeConfig });
  const { process, fence } = await service.read();
  const base = { card, process, fence, confirmed: true as const };
  await expect(service.save({ ...base, fields: { bearer: plantedValue } })).rejects.toMatchObject({ code: "credential_unavailable" });
  expect(merge).not.toHaveBeenCalled();
  await expect(service.save({ ...base, mode: "tokens-only", fields: { bearer: plantedValue } })).rejects.toMatchObject({ code: "credential_outcome_unknown" });
  const fresh = createCredentialSetupService(f);
  expect((await fresh.read()).cards.find((item) => item.id === card)).toMatchObject({ configPending: true });
  expect(await readFile(fences.credentialFencePath(f.configPath), "utf8")).not.toContain(plantedValue);
  const before = await readFile(f.dotenvPath, "utf8");
  const output: string[] = [];
  expect(await runReconcileCredentials(f.configPath, card, { interactive: true, print: (line) => output.push(line), ask: async () => "confirm-stored-tokens" }, f.cwd)).toBe(0);
  expect(fences.hasCredentialFence(f.configPath)).toBe(false);
  expect(await readFile(f.dotenvPath, "utf8")).toBe(before);
  expect(await readFile(f.configPath, "utf8")).toBe(original);
  expect(output.join(" ")).not.toContain(plantedValue);
  expect(writeConfig).not.toHaveBeenCalled();
  expect(merge).toHaveBeenCalledTimes(2);
});

it("stores the missing Slack token separately, refuses legacy Enable, and keeps both keys out of config", async () => {
  const f = await fixture({ slack: { enabled: false, allowedChannelIds: ["CGROVE01"] } });
  const service = createCredentialSetupService(f);
  const input = async () => {
    const { fence, process } = await service.read();
    return { card: "slack" as const, fence, process, confirmed: true as const };
  };
  const original = await readFile(f.configPath, "utf8");
  await expect(service.save({ ...await input(), fields: { bot: plantedValue, app: `${plantedValue}-app` } })).rejects.toMatchObject({ code: "credential_unavailable" });
  await expect(service.save({ ...await input(), mode: "tokens-only", fields: { bot: plantedValue, allowedIds: "CGROVE01" } })).rejects.toMatchObject({ code: "credential_invalid" });
  await expect(service.save({ ...await input(), mode: "tokens-only", fields: { bot: plantedValue } })).resolves.toMatchObject({ outcome: "saved" });
  await expect(service.save({ ...await input(), mode: "tokens-only", fields: { app: `${plantedValue}-app` } })).resolves.toMatchObject({ outcome: "saved" });
  expect(await readFile(f.configPath, "utf8")).toBe(original);
  expect(JSON.stringify(await service.read())).not.toContain(plantedValue);
});

it.each(["before-merge", "after-merge"] as const)("persists a content-free fence when interrupted %s, and reconciles without replay", async (wedge) => {
  const { hasCredentialFence, readCredentialFence } = await import("../setup/channel-credential-fence.js");
  const { runReconcileCredentials } = await import("../cli/commands/cli-reconcile-credentials-command.js");
  const f = await fixture({ slack: { enabled: false, allowedChannelIds: ["CGROVE01"] } });
  const merge = vi.fn(async (...args: Parameters<typeof mergeSecretEnvFile>) => {
    if (args[2]?.dryRun) { expect(hasCredentialFence(f.configPath)).toBe(false); return mergeSecretEnvFile(...args); }
    expect(hasCredentialFence(f.configPath)).toBe(true);
    expect(await readCredentialFence(f.configPath)).toMatchObject({ card: "slack", phase: "publishing" });
    if (wedge === "after-merge") await mergeSecretEnvFile(...args);
    throw new Error(plantedValue);
  });
  const service = createCredentialSetupService(f, { merge });
  const { fence, process } = await service.read();
  await expect(service.save({ card: "slack", process, fence, mode: "tokens-only", confirmed: true, fields: { bot: plantedValue, app: `${plantedValue}-app` } })).rejects.toMatchObject({ code: "credential_outcome_unknown" });
  expect(hasCredentialFence(f.configPath)).toBe(true);
  expect(JSON.stringify(await readCredentialFence(f.configPath))).not.toContain(plantedValue);
  const replacement = await createCredentialSetupService(f).read();
  expect(replacement.cards.find(({ id }) => id === "slack")?.configPending).toBe(true);
  const output = vi.fn();
  await expect(runReconcileCredentials(f.configPath, "slack", { interactive: false, print: output, ask: async () => "finish" })).resolves.toBe(1);
  expect(hasCredentialFence(f.configPath)).toBe(true);
  const existing = await readFile(f.dotenvPath, "utf8").catch(() => undefined);
  await expect(runReconcileCredentials(f.configPath, "slack", { interactive: true, print: output, ask: async () => wedge === "after-merge" ? "finish" : "keep-disabled" }, f.cwd)).resolves.toBe(0);
  expect(await readFile(f.dotenvPath, "utf8").catch(() => undefined)).toBe(existing);
  expect(JSON.parse(await readFile(f.configPath, "utf8")).slack.enabled).toBe(wedge === "after-merge");
  expect(hasCredentialFence(f.configPath)).toBe(false);
  expect(merge).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(output.mock.calls)).not.toContain(plantedValue);
});

it("rolls back the newly written fence if restart wins before the token merge", async () => {
  const { hasCredentialFence } = await import("../setup/channel-credential-fence.js");
  const f = await fixture();
  const merge = vi.fn(mergeSecretEnvFile);
  const service = createCredentialSetupService({ ...f, canWrite: () => !hasCredentialFence(f.configPath) }, { merge });
  const { process, fence } = await service.read();
  await expect(service.save({ card: "telegram", process, fence, confirmed: true, mode: "tokens-only", fields: { bot: plantedValue } })).rejects.toMatchObject({ code: "credential_unavailable" });
  expect(merge).toHaveBeenCalledTimes(1);
  expect(merge.mock.calls[0]?.[2]?.dryRun).toBe(true);
  expect(hasCredentialFence(f.configPath)).toBe(false);
  await expect(stat(f.dotenvPath)).rejects.toMatchObject({ code: "ENOENT" });
});

it("retains the verified fence if the worker stops before clearing it, then confirms without rewriting", async () => {
  const f = await fixture();
  const { beginCredentialPublication, verifyCredentialPublication, readCredentialFence, withCredentialPublication } = await import("../setup/channel-credential-fence.js");
  const { runReconcileCredentials } = await import("../cli/commands/cli-reconcile-credentials-command.js");
  const before = await readFile(f.configPath, "utf8");
  await withCredentialPublication(f.configPath, async () => {
    const fence = await beginCredentialPublication(f.configPath, f.dotenvPath, "telegram");
    await mergeSecretEnvFile(f.dotenvPath, { MONO_AGENT_TELEGRAM_ENABLED: "false", MONO_AGENT_TELEGRAM_BOT_TOKEN: plantedValue });
    await verifyCredentialPublication(fence);
  });
  expect(await readCredentialFence(f.configPath)).toMatchObject({ phase: "verified" });
  const stored = await readFile(f.dotenvPath, "utf8");
  const output = vi.fn();
  expect(await runReconcileCredentials(f.configPath, "telegram", { interactive: true, print: output, ask: async () => "confirm-stored-tokens" }, f.cwd)).toBe(0);
  expect(await readCredentialFence(f.configPath)).toBeUndefined();
  expect(await readFile(f.configPath, "utf8")).toBe(before);
  expect(await readFile(f.dotenvPath, "utf8")).toBe(stored);
  expect(JSON.stringify(output.mock.calls)).not.toContain(plantedValue);
});

it("reports a startup shadow without misclassifying a later durable rotation", async () => {
  const f = await fixture();
  const name = "MONO_AGENT_TELEGRAM_BOT_TOKEN";
  await mergeSecretEnvFile(f.dotenvPath, { [name]: plantedValue });
  const shadowed = createCredentialSetupService({ ...f, env: { [name]: `${plantedValue}-shell` } });
  const loaded = createCredentialSetupService({ ...f, env: { [name]: plantedValue } });
  expect((await shadowed.readStartupShadow())(name)).toBe(true);
  expect((await loaded.readStartupShadow())(name)).toBe(false);
  await mergeSecretEnvFile(f.dotenvPath, { [name]: `${plantedValue}-rotated` }, { replaceKeys: [name] });
  await loaded.read();
  expect((await loaded.readStartupShadow())(name)).toBe(false);
});

it("prints terminal recovery before foreground or background start/restart dispatch, and a repair path for an unreadable fence", async () => {
  const { beginCredentialPublication, credentialFencePath, withCredentialPublication } = await import("../setup/channel-credential-fence.js");
  const { runBackgroundCommand, runStart } = await import("../cli/commands/cli-background-command.js");
  const { runReconcileCredentials } = await import("../cli/commands/cli-reconcile-credentials-command.js");
  const { parseCliArgs } = await import("../cli/cli-args.js");
  const f = await fixture();
  await withCredentialPublication(f.configPath, () => beginCredentialPublication(f.configPath, f.dotenvPath, "telegram"));
  const output = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    const foreground = parseCliArgs(["start", "--foreground", "--config", f.configPath]);
    const background = parseCliArgs(["start", "--config", f.configPath]);
    expect(await runStart(foreground, {}, false, false, "darwin")).toBe(1);
    expect(await runStart(foreground, {}, true, false, "darwin")).toBe(0);
    expect(await runStart(foreground, {}, false, true, "linux")).toBe(0);
    expect(await runBackgroundCommand(background, "start", {}, "darwin")).toBe(1);
    expect(await runBackgroundCommand(background, "restart", {}, "linux")).toBe(1);
    const hints = output.mock.calls.map(([text]) => String(text));
    expect(hints).toHaveLength(5);
    for (const hint of hints) expect(hint).toMatch(/mono-agent reconcile-credentials --config .* --card telegram/u);
    const path = credentialFencePath(f.configPath);
    await writeFile(path, "{");
    const print = vi.fn(), ask = vi.fn();
    expect(await runReconcileCredentials(f.configPath, "telegram", { interactive: true, print, ask }, f.cwd)).toBe(1);
    expect(print).toHaveBeenCalledWith(expect.stringContaining(path));
    expect(ask).not.toHaveBeenCalled();
    expect(await readFile(path, "utf8")).toBe("{");
  } finally { output.mockRestore(); }
});

it("fails closed on a corrupt fence before foreground and managed startup, with exact repair guidance", async () => {
  const { runBackgroundCommand, runStart } = await import("../cli/commands/cli-background-command.js");
  const { parseCliArgs } = await import("../cli/cli-args.js");
  const preflight = vi.spyOn(await import("../service/start-preflight.js"), "ensureStartable").mockResolvedValue({ ok: false, code: 2, kind: "missing-config", configPath: "unused" });
  const workerLease = vi.spyOn(await import("../service/background/background-worker-lease.js"), "acquireBackgroundWorkerLease").mockResolvedValue(undefined);
  const publication = vi.spyOn(await import("../service/managed-runtime/managed-runtime-publication.js"), "waitForManagedRuntimePublication").mockResolvedValue(undefined);
  const f = await fixture();
  const path = fences.credentialFencePath(f.configPath);
  await fences.withCredentialPublication(f.configPath, () => fences.beginCredentialPublication(f.configPath, f.dotenvPath, "webhook"));
  await writeFile(path, "{");
  const log = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const args = parseCliArgs(["start", "--config", f.configPath]);
  const cases = [
    { start: () => runStart({ ...args, foreground: true }, {}, false, false, "darwin"), code: 1 },
    { start: () => runStart({ ...args, foreground: true }, {}, true, false, "darwin"), code: 0 },
    { start: () => runStart({ ...args, foreground: true }, {}, false, true, "linux"), code: 0 },
    { start: () => runBackgroundCommand(args, "start", {}, "darwin"), code: 1 },
    { start: () => runBackgroundCommand(args, "start", {}, "linux"), code: 1 },
  ];
  // Every entry point must report the repair path without reaching lifecycle setup.
  for (const { start, code } of cases) {
    log.mockClear();
    expect(await start()).toBe(code);
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`Token setup could not be verified. Token setup fence: ${path}`));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Back up the unreadable fence and remove only that file."));
  }
  expect(preflight).not.toHaveBeenCalled();
  expect(workerLease).not.toHaveBeenCalled();
  expect(publication).not.toHaveBeenCalled();
  expect(await readFile(path, "utf8")).toBe("{");
});

it("attests relative files from the original start directory when config lives elsewhere", async () => {
  const { beginCredentialPublication, hasCredentialFence, withCredentialPublication } = await import("../setup/channel-credential-fence.js");
  const { runReconcileCredentials } = await import("../cli/commands/cli-reconcile-credentials-command.js");
  const f = await fixture({ telegram: { enabled: false, allowedChatIds: ["101"] } });
  await mkdir(join(f.cwd, "configs"));
  const relativePath = join("configs", "fixture.json");
  const configPath = join(f.cwd, relativePath);
  await rename(f.configPath, configPath);
  await mergeSecretEnvFile(f.dotenvPath, { MONO_AGENT_TELEGRAM_BOT_TOKEN: plantedValue });
  await withCredentialPublication(configPath, () => beginCredentialPublication(configPath, f.dotenvPath, "telegram"));
  const ask = vi.fn(async () => {
    await writeFile(join(f.cwd, "IDENTITY.md"), "# Changed during confirmation\n");
    return "finish";
  });
  expect(await runReconcileCredentials(relativePath, "telegram", { interactive: true, print: vi.fn(), ask }, f.cwd)).toBe(1);
  expect(ask).toHaveBeenCalledOnce();
  expect(hasCredentialFence(configPath)).toBe(true);
  expect(await runReconcileCredentials(relativePath, "telegram", { interactive: true, print: vi.fn(), ask: async () => "finish" }, f.cwd)).toBe(0);
  expect(hasCredentialFence(configPath)).toBe(false);
});


it.each(["true", "false"] as const)("clears the hold without touching config or dotenv with ENABLED=%s and no durable token", async (enabled) => {
  const f = await fixture({ telegram: { enabled: true, allowedChatIds: ["101"] } });
  const config = await readFile(f.configPath, "utf8");
  const dotenv = `MONO_AGENT_TELEGRAM_ENABLED=${enabled}\n`;
  await writeFile(f.dotenvPath, dotenv, { mode: 0o600 });
  await fences.withCredentialPublication(f.configPath, () => fences.beginCredentialPublication(f.configPath, f.dotenvPath, "telegram"));
  const print = vi.fn();
  const ask = vi.fn(async () => "keep-disabled");
  expect(await runReconcileCredentials(f.configPath, "telegram", { interactive: true, print, ask }, f.cwd)).toBe(0);
  expect(ask).toHaveBeenCalledWith(expect.stringContaining("keep-disabled"));
  expect(print).toHaveBeenCalledWith(expect.stringContaining("does not change activation or save tokens"));
  if (enabled === "true") expect(print).toHaveBeenCalledWith(expect.stringContaining("Before starting, repair activation or tokens."));
  else expect(print).not.toHaveBeenCalledWith(expect.stringContaining("MONO_AGENT_TELEGRAM_ENABLED=false"));
  expect(fences.hasCredentialFence(f.configPath)).toBe(false);
  expect(await readFile(f.configPath, "utf8")).toBe(config);
  expect(await readFile(f.dotenvPath, "utf8")).toBe(dotenv);
});

it.each([
  ["activation is config-owned", "telegram", "MONO_AGENT_TELEGRAM_BOT_TOKEN=fictional-value\n"],
  ["no Telegram token is stored", "telegram", "MONO_AGENT_TELEGRAM_ENABLED=true\n"],
  ["only one Slack token is stored", "slack", "MONO_AGENT_SLACK_ENABLED=true\nMONO_AGENT_SLACK_BOT_TOKEN=fictional-value\n"],
] as const)("rejects the CLI confirmation when %s", async (_label, card, original) => {
  const f = await fixture({ [card]: card === "slack" ? { enabled: false, allowedChannelIds: ["CGROVE01"] } : { enabled: false, allowedChatIds: ["101"] } });
  const config = await readFile(f.configPath, "utf8");
  await writeFile(f.dotenvPath, original, { mode: 0o600 });
  await fences.withCredentialPublication(f.configPath, () => fences.beginCredentialPublication(f.configPath, f.dotenvPath, card));
  const print = vi.fn();
  const ask = vi.fn(async () => "confirm-stored-tokens");
  expect(await runReconcileCredentials(f.configPath, card, { interactive: true, print, ask }, f.cwd)).toBe(1);
  if (card === "slack") {
    expect(ask).not.toHaveBeenCalled();
    expect(print).toHaveBeenCalledWith(expect.stringMatching(/MONO_AGENT_SLACK_ENABLED=false.*MONO_AGENT_SLACK_BOT_TOKEN and MONO_AGENT_SLACK_APP_TOKEN.*--card slack/u));
  } else {
    expect(ask).toHaveBeenCalledWith(expect.stringContaining("keep-disabled"));
    expect(ask).not.toHaveBeenCalledWith(expect.stringContaining("confirm-stored-tokens"));
  }
  expect(fences.hasCredentialFence(f.configPath)).toBe(true);
  expect(await readFile(f.configPath, "utf8")).toBe(config);
  expect(await readFile(f.dotenvPath, "utf8")).toBe(original);
});

it("keeps the fence when dotenv changes after CLI re-attestation and before clear", async () => {
  const f = await fixture();
  const original = "MONO_AGENT_TELEGRAM_ENABLED=true\nMONO_AGENT_TELEGRAM_BOT_TOKEN=fictional-value\n";
  const changed = original + "# Owner edited the file\n";
  const config = await readFile(f.configPath, "utf8");
  await writeFile(f.dotenvPath, original, { mode: 0o600 });
  await fences.withCredentialPublication(f.configPath, () => fences.beginCredentialPublication(f.configPath, f.dotenvPath, "telegram"));
  const clear = fences.clearCredentialPublication;
  const inject = vi.spyOn(fences, "clearCredentialPublication").mockImplementation(async (...args) => {
    await writeFile(f.dotenvPath, changed);
    return clear(...args);
  });
  try {
    expect(await runReconcileCredentials(f.configPath, "telegram", { interactive: true, print: vi.fn(), ask: async () => "confirm-stored-tokens" }, f.cwd)).toBe(1);
    expect(inject).toHaveBeenCalledOnce();
    expect(fences.hasCredentialFence(f.configPath)).toBe(true);
    expect(await readFile(f.dotenvPath, "utf8")).toBe(changed);
    expect(await readFile(f.configPath, "utf8")).toBe(config);
  } finally { inject.mockRestore(); }
});

it.each([["webhook", "MONO_AGENT_WEBHOOK"], ["openai-api", "MONO_AGENT_OPENAI_API"]] as const)("holds %s restart, refuses unsafe reconciliation choices and prints the actual bearer variable", async (card, prefix) => {
  const f = await fixture();
  await writeFile(f.dotenvPath, `${prefix}_ENABLED=true\n`, { mode: 0o600 });
  await fences.withCredentialPublication(f.configPath, () => fences.beginCredentialPublication(f.configPath, f.dotenvPath, card));
  const common = { ...f, card };
  await expect(inspectCredentialReconciliation({ ...common, choice: "confirm-stored-tokens" })).rejects.toThrow("A stored bearer could not be confirmed.");
  await expect(inspectCredentialReconciliation({ ...common, choice: "keep-disabled" })).rejects.toThrow("Disable the listener in the environment first.");
  await expect(inspectCredentialReconciliation({ ...common, choice: "finish" })).rejects.toThrow("Confirm the bearer separately");
  const print = vi.fn(), ask = vi.fn();
  expect(await runReconcileCredentials(f.configPath, card, { interactive: true, print, ask }, f.cwd)).toBe(1);
  expect(print.mock.calls.flat().join("\n")).toContain(`store the intended ${card === "webhook" ? "MONO_AGENT_WEBHOOK_API_KEY" : "MONO_AGENT_OPENAI_API_KEY"} `);
  expect(print.mock.calls.flat().join("\n")).not.toContain(`${prefix}_ENABLED=true`);
  expect(ask).not.toHaveBeenCalled();
  const { parseCliArgs } = await import("../cli/cli-args.js");
  const { runBackgroundCommand } = await import("../cli/commands/cli-background-command.js");
  const log = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    expect(await runBackgroundCommand(parseCliArgs(["restart", "--config", f.configPath]), "restart", {}, "darwin")).toBe(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Bearer setup is unfinished"));
  } finally { log.mockRestore(); }
  expect(fences.hasCredentialFence(f.configPath)).toBe(true);
});

const managedFenceCases = (["darwin", "linux"] as const).flatMap((platform) =>
  (["loaded", "running", "cold", "became-loaded", "unverified"] as const).map((state) => ({ platform, state })));

it.each(managedFenceCases)("$platform managed start with a listener fence and $state state", async ({ platform, state }) => {
  const { parseCliArgs } = await import("../cli/cli-args.js");
  const { runBackgroundCommand } = await import("../cli/commands/cli-background-command.js");
  const f = await fixture();
  await writeFile(f.dotenvPath, "", { mode: 0o600 });
  await fences.withCredentialPublication(f.configPath, () => fences.beginCredentialPublication(f.configPath, f.dotenvPath, "webhook"));
  const args = parseCliArgs(["start", "--config", f.configPath, "--env-file", f.dotenvPath]);
  const log = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const preflight = vi.spyOn(await import("../service/start-preflight.js"), "ensureStartable").mockResolvedValue({ ok: true });
  const snapshots = await import("../service/background/background-snapshot.js");
  vi.spyOn(snapshots, "captureBackgroundSnapshot").mockResolvedValue({ schema: snapshots.BACKGROUND_SNAPSHOT_SCHEMA,
    configPath: f.configPath, configFingerprint: "a", dotenvPath: f.dotenvPath, dotenvFingerprint: "b",
    identityPath: join(f.cwd, "IDENTITY.md"), identityFingerprint: "c", operationalEnvironmentFingerprint: "d" });
  let locked = false;
  const release = async () => { locked = false; };
  const launch = vi.fn(async () => { expect(locked).toBe(true); });
  const occupied = () => state === "loaded" || state === "running" || locked && state === "became-loaded";
  const states: boolean[] = [];
  if (platform === "darwin") {
    vi.spyOn(await import("../service/launchd/launchd-lifecycle-lock.js"), "acquireFilesystemLifecycleLock").mockImplementation(async () => { locked = true; return release; });
    vi.spyOn(await import("../service/launchd/managed-settings-operation.js"), "readManagedSettingsOperation").mockResolvedValue(undefined);
    vi.spyOn(await import("../service/update/managed-clone-guard.js"), "managedCloneLifecycleGuard").mockResolvedValue({ kind: "not-applicable" });
    const { defaultBackgroundDeps } = await import("../service/background/deps.js");
    const deps = defaultBackgroundDeps();
    vi.spyOn(await import("../service/background/deps.js"), "defaultBackgroundDeps").mockReturnValue({ ...deps, runner: async ([cmd, label]) => {
      expect(cmd).toBe("print"); expect(label).toMatch(/^gui\//u);
      states.push(locked);
      if (state === "unverified") return { code: 127, stdout: "", stderr: "unavailable" };
      if (!occupied()) return { code: 113, stdout: "", stderr: "not loaded" };
      return { code: 0, stdout: state === "running" ? "worker = {\n\tpid = 1234\n}" : "worker = {\n\tstate = waiting\n}", stderr: "" };
    } });
    vi.spyOn(await import("../service/background/background.js"), "startBackground").mockImplementation(async () => { await launch(); return 0; });
  } else {
    const systemd = await import("../service/systemd/systemd.js");
    vi.spyOn(systemd, "withSystemdLock").mockImplementation(async (_id, _deps, start) => {
      locked = true;
      try { return await start(); } finally { await release(); }
    });
    vi.spyOn(systemd, "readSystemdDefinition").mockResolvedValue(undefined);
    vi.spyOn(systemd, "startSystemd").mockImplementation(launch);
    vi.spyOn(await import("@mono-agent/observability"), "listTraceSources").mockResolvedValue({ registryDir: f.cwd, sources: [], warnings: [] });
    vi.spyOn(systemd, "inspectSystemd").mockImplementation(async () => {
      states.push(locked);
      if (state === "unverified") throw new Error("unavailable");
      return { loadState: occupied() ? "loaded" : "not-found", activeState: state === "running" ? "active" : "inactive",
        subState: state === "running" ? "running" : "dead", pid: state === "running" ? 1234 : 0,
        startedAt: "", enabled: false, fragmentPath: "", restart: "", execStart: "", restartPreventExitStatus: "", successExitStatus: "" };
    });
  }
  expect(await runBackgroundCommand(args, "restart", {}, platform)).toBe(1);
  const restartMessage = log.mock.calls[0]?.[0];
  expect(restartMessage).toEqual(expect.stringContaining("Bearer setup is unfinished"));
  expect(states).toEqual([]);
  log.mockClear();
  if (state === "cold") {
    expect(await runBackgroundCommand(args, "start", {}, platform)).toBe(0);
    expect(launch).toHaveBeenCalledOnce();
    expect(states.slice(0, 2)).toEqual([false, true]);
    expect(log).not.toHaveBeenCalled();
  } else {
    expect(await runBackgroundCommand(args, "start", {}, platform)).toBe(1);
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Bearer setup is unfinished"));
    const message = String(log.mock.calls[0]?.[0]);
    expect(message).toMatch(/loaded even without a running worker, or its state cannot be confirmed/u);
    expect(message).toMatch(/mono-agent reconcile-credentials .* --card webhook/u);
    expect(message).toContain("run mono-agent stop first");
    expect(launch).not.toHaveBeenCalled();
    expect(states).toEqual(state === "became-loaded" ? [false, true] : [false]);
    expect(preflight).toHaveBeenCalledTimes(state === "became-loaded" ? 1 : 0);
  }
  expect(fences.hasCredentialFence(f.configPath)).toBe(true);
});
