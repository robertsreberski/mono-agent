import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { parseAgentSettingsPreview, parseAgentSettingsSnapshot } from "@mono-agent/channel-operator";
import { startWebServer } from "@mono-agent/web";
import { resolveJsonMonoAgentConfig } from "@mono-agent/config";
import { createTuiChannelDriver, startAppOwnedTuiChannel } from "../channels/drivers/tui.js";
import { createAgentSettingsService } from "../setup/agent-settings.js";
import type { ProviderModelCatalog } from "../providers/provider-model-catalog.js";

it("runs the app-owned operator and Web path, with no restart or publication until confirmed", async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "agent-settings-roundtrip-")));
  const cleanups: (() => Promise<unknown>)[] = [];
  try {
    const configPath = join(cwd, "mono-agent.config.json");
    const json = { agent: { name: "Atlas" }, runtime: { model: "openai-codex:gpt-6.1-terra" }, context: { identityPath: "IDENTITY.md" }, tools: { allowedTools: ["Read"] } };
    const original = `\n${JSON.stringify(json)}\r\n`;
    await writeFile(configPath, original);
    await writeFile(join(cwd, "IDENTITY.md"), "# Fictional agent\n");
    const driver = createTuiChannelDriver({ discoverModels: async () => [], discoverProviders: async () => [] });
    const channelInput = { cwd, coreConfig: resolveJsonMonoAgentConfig({ cwd, json }), config: await driver.loadConfig({ cwd, configPath, env: {} }),
      responder: { respond: vi.fn(async () => ({ text: "unused" })) }, onFailure: vi.fn() };
    const owner = (catalog: ProviderModelCatalog) => createAgentSettingsService({ cwd, configPath, env: {}, loaded: channelInput.coreConfig, catalog, provenance: async () => "Synthetic", routeInputsKnown: true, log: vi.fn() });
    expect(startAppOwnedTuiChannel({ ...driver }, channelInput, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, owner)).toBeUndefined();
    const channel = await startAppOwnedTuiChannel(driver, channelInput, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, owner);
    if (!channel) throw new Error("App-owned driver not available");
    cleanups.push(channel.stop);
    const web = await startWebServer({ port: 0, voice: false, stateDir: join(cwd, "console-fixture"), discoveryIntervalMs: 0, purgeIntervalMs: 0,
      discoverImpl: async () => [{ baseUrl: channel.summary.baseUrl as string, source: { schema: "agent-runtime.trace-source.v1" as const, sourceId: "atlas", label: "Atlas", artifactDir: join(cwd, "artifacts"), pid: process.pid, status: "running" as const, health: "running" as const, startedAt: new Date(performance.timeOrigin).toISOString(), updatedAt: new Date().toISOString(), warnings: [] } }] });
    cleanups.push(web.stop);
    const url = `${web.url}api/v1/agents/atlas/agent-settings`;
    const headers = { "X-Mono-Agent-Web-Origin": new URL(web.url).origin, "Content-Type": "application/json" };
    const post = (action: string, input: unknown) => fetch(`${url}/${action}`, { headers, method: "POST", body: JSON.stringify(input) });
    const read = async () => parseAgentSettingsSnapshot(await (await fetch(url, { headers })).json());
    const first = await read();
    const input = { version: 1, revision: first.revision, process: first.process, intent: { kind: "edit", edits: [{ kind: "set", field: "agent.name", value: "Grove" }] } };
    const noOp = parseAgentSettingsPreview(await (await post("preview", { ...input, intent: { kind: "edit", edits: [] } })).json());
    expect(noOp.kind).toBe("no-op"); expect(noOp).not.toHaveProperty("receipt");
    await expect(readFile(`${configPath}.bak`)).rejects.toMatchObject({ code: "ENOENT" });
    const preview = parseAgentSettingsPreview(await (await post("preview", input)).json());
    expect(preview.kind).toBe("ready");
    expect(await readFile(configPath, "utf8")).toBe(original); // Abandon this review; it writes nothing.
    await writeFile(configPath, `${original}\n`);
    if (preview.kind !== "ready") throw new Error("Missing ready review");
    const request = { version: 1, process: first.process, receipt: preview.receipt, confirmed: true };
    expect(await (await post("save", request)).json()).toMatchObject({ error: { code: "agent_settings_conflict" } });
    const fresh = await read();
    const reviewed = parseAgentSettingsPreview(await (await post("preview", { ...input, revision: fresh.revision })).json());
    if (reviewed.kind !== "ready") throw new Error("Missing ready review");
    expect(await (await post("save", { ...request, receipt: reviewed.receipt })).json()).toMatchObject({ kind: "saved", apply: "next-start" });
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({ ...json, agent: { name: "Grove" } });
    const saved = await read();
    expect(saved.fields.find(({ id }) => id === "agent.name")).toMatchObject({ saved: { state: "value", value: "Grove" }, loaded: { state: "value", value: "Atlas" } });
    const undo = parseAgentSettingsPreview(await (await post("preview", { ...input, revision: saved.revision, intent: { kind: "undo" } })).json());
    if (undo.kind !== "ready") throw new Error("Missing Undo review");
    expect(await (await post("save", { ...request, receipt: undo.receipt })).json()).toMatchObject({ kind: "undone" });
    expect(await readFile(configPath, "utf8")).toBe(`${original}\n`);
    expect(channelInput.responder.respond).not.toHaveBeenCalled();
  } finally { for (const cleanup of cleanups.reverse()) await cleanup(); await rm(cwd, { force: true, recursive: true }); }
}, 90_000);
