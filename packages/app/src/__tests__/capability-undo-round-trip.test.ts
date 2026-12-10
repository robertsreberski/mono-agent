import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { startTuiAdapter, type CapabilityActionsSnapshot, type CapabilityActionPreview, type CapabilityActionSaved, type CapabilityActionInput, type CapabilityActionSaveInput, type SettingsV2Snapshot, type SettingsV2Group, type SettingsV2Preview, type SettingsV2PreviewInput, type SettingsV2SaveInput, type SettingsV2Saved } from "@mono-agent/channel-operator";
import { startWebServer } from "@mono-agent/web";
import { resolveJsonMonoAgentConfig } from "@mono-agent/config";
import { createAgentSettingsService } from "../setup/agent-settings.js";
import { createCapabilityActionsService } from "../setup/capability-actions.js";

it("round-trips Undo browser proxy → real agent → guarded restore, then refuses a second Undo and a stale one", async () => {
  let root = await mkdtemp(join(tmpdir(), "undo-round-trip-"));
  const cleanup: Array<() => Promise<unknown> | void> = [];
  try {
    root = await realpath(root);
    const configPath = join(root, "mono-agent.config.json");
    const original = JSON.stringify({ runtime: { model: "openai-codex:gpt-6.1-terra" }, context: { identityPath: "IDENTITY.md" }, tools: { allowedTools: ["Read"], disallowedTools: ["Bash"] } });
    await writeFile(configPath, original, { mode: 0o600 }); await writeFile(join(root, "IDENTITY.md"), "# Fictional Agent\n");
    const responder = { respond: async () => ({ text: "No model calls" }) };
    const input = { cwd: root, configPath, env: {} };
    const agentSettings = createAgentSettingsService({ ...input, loaded: resolveJsonMonoAgentConfig({ cwd: root, json: JSON.parse(original) }),
      routeInputsKnown: true, provenance: async () => "Fixture", catalog: { lookup: () => undefined, isEmbeddingOnly: () => false, listProviders: () => [] } });
    const adapter = await startTuiAdapter({ port: 0, responder, capabilityActions: createCapabilityActionsService(input), agentSettings });
    cleanup.push(() => adapter.stop());
    const web = await startWebServer({ port: 0, stateDir: join(root, "web"), voice: false, discoveryIntervalMs: 0, purgeIntervalMs: 0,
      discoverImpl: async () => [adapter].map((server) => ({ baseUrl: server.baseUrl, source: { schema: "agent-runtime.trace-source.v1" as const, sourceId: "fictional", label: "Synthetic", artifactDir: join(root, "artifacts"), pid: process.pid, status: "running" as const, health: "running" as const, startedAt: new Date(performance.timeOrigin).toISOString(), updatedAt: new Date().toISOString(), warnings: [] } })) });
    cleanup.push(() => web.stop());
    const nativeFetch = globalThis.fetch;
    const apiUrl = new URL("../../../web/webapp/src/api.ts", import.meta.url).href;
    const meterUrl = new URL("../../../web/webapp/src/data-usage.ts", import.meta.url).href;
    const { api: browserApi } = await import(apiUrl) as { api: {
      capabilityActions(sourceId: string): Promise<CapabilityActionsSnapshot>;
      previewCapabilityAction(sourceId: string, input: CapabilityActionInput): Promise<CapabilityActionPreview>;
      agentSettingsV2(sourceId: string, group: SettingsV2Group): Promise<SettingsV2Snapshot>;
      previewAgentSettingsV2(sourceId: string, input: SettingsV2PreviewInput): Promise<SettingsV2Preview>;
      saveAgentSettingsV2(sourceId: string, input: SettingsV2SaveInput): Promise<SettingsV2Saved>;
      saveCapabilityAction(sourceId: string, input: CapabilityActionSaveInput): Promise<CapabilityActionSaved>;
    } };
    const { resetDataUsage } = await import(meterUrl) as { resetDataUsage(): void };
    vi.stubGlobal("window", { location: { origin: new URL(web.url).origin }, setTimeout, clearTimeout });
    cleanup.push(() => { try { resetDataUsage(); } finally { vi.unstubAllGlobals(); } });
    vi.stubGlobal("fetch", (url: string | URL, init?: RequestInit) => nativeFetch(new URL(String(url), web.url), init));
    const metadata = await browserApi.capabilityActions("fictional");
    expect(metadata.actions.find((action) => action.id === "config-undo")).toMatchObject({ available: false, reason: "undo-unavailable" });
    const memory = { action: "memory-lite" as const, process: metadata.process };
    const memoryPreview = await browserApi.previewCapabilityAction("fictional", memory);
    expect((await browserApi.saveCapabilityAction("fictional", { ...memory, expectedVersion: memoryPreview.expectedVersion, confirmed: true })).changed).toBe(true);
    expect(JSON.parse(await readFile(configPath, "utf8"))).toMatchObject({ memory: { mode: "lite" } });
    const undoable = await browserApi.capabilityActions("fictional");
    expect(undoable.actions.find((action) => action.id === "config-undo")).toMatchObject({ available: false, reason: "candidate-invalid" });
    await expect(browserApi.previewCapabilityAction("fictional", { action: "config-undo", process: undoable.process })).rejects.toMatchObject({ status: 409 });
    const { version, revision, process: identity, undo } = await browserApi.agentSettingsV2("fictional", "sandbox");
    expect(undo).toBe("requires-v2-review");
    const undoPreview = await browserApi.previewAgentSettingsV2("fictional", { version, process: identity, revision, intent: { kind: "undo" } });
    expect(undoPreview).toMatchObject({ kind: "ready", effects: [{ code: "other-config-restored" }] });
    if (undoPreview.kind !== "ready") throw new Error("Expected a reviewed restore.");
    expect((await browserApi.saveAgentSettingsV2("fictional", { version, process: identity, receipt: undoPreview.receipt, confirmed: true })).kind).toBe("undone");
    expect(await readFile(configPath, "utf8")).toBe(original);
    await expect(readFile(`${configPath}.bak`)).rejects.toMatchObject({ code: "ENOENT" });
    const consumed = await browserApi.capabilityActions("fictional");
    expect(consumed.actions.find((action) => action.id === "config-undo")).toMatchObject({ available: false, reason: "undo-unavailable" });
    await expect(browserApi.previewCapabilityAction("fictional", { action: "config-undo", process: consumed.process })).rejects.toMatchObject({ status: 409 });
    // A fresh save followed by a manual edit fences Undo instead of guessing.
    const again = await browserApi.previewCapabilityAction("fictional", memory);
    await browserApi.saveCapabilityAction("fictional", { ...memory, expectedVersion: again.expectedVersion, confirmed: true });
    await writeFile(configPath, `${(await readFile(configPath, "utf8")).trimEnd().slice(0, -1)},"manual": true }\n`);
    const stale = await browserApi.capabilityActions("fictional");
    expect(stale.actions.find((action) => action.id === "config-undo")).toMatchObject({ available: false, reason: "undo-stale" });
    await expect(browserApi.previewCapabilityAction("fictional", { action: "config-undo", process: stale.process })).rejects.toMatchObject({ status: 409 });
    expect(await readFile(configPath, "utf8")).toContain('"manual": true');
  } finally {
    const errors: unknown[] = [];
    for (const dispose of cleanup.reverse()) { try { await dispose(); } catch (error) { errors.push(error); } }
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true });
    if (errors.length) throw new AggregateError(errors, "Round-trip cleanup failed");
  }
}, 90_000);
