import { trustedTestScratch } from "./trusted-test-scratch.js";
import { browserIntentFor, browserTurnOperator } from "../channels/browser-intent.js";
import { browserReadinessFor } from "../channels/browser-readiness.js";
import { ToolHistoryReader, ToolHistoryWriter } from "@mono-agent/conversation";
import { createJsonlRunRecorder } from "@mono-agent/observability";
import { handleToolsHistoryRequest } from "./fixtures/history-scopes.js";
import { handleRunsHistoryRequest } from "./fixtures/history-scopes.js";
import { resolveJsonMonoAgentConfig, DEFAULT_REPLY_FILE_STORAGE_MAX_BYTES } from "@mono-agent/config";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createMonoRuntime } from "@mono-agent/turn/host";
import { parseMonoRuntimeModelReference } from "@mono-agent/turn/host/config";
import type { MonoRuntimeLike, RuntimeModelReference, RuntimeResult, RuntimeRunOptions } from "@mono-agent/turn/host/types";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadAppCoreConfig } from "../composition/app-config.js";
import {
  buildResponder,
  replyArtifactStorageMaxBytesForMcpApps,
  requestModelOverrideRuntimeOptions as createRequestModelOverrideRuntimeOptions,
  type ResponderControllerPort,
} from "../host/app-controller-responder.js";
import { DEFAULT_MCP_APP_AUDIT_STORAGE_MAX_BYTES } from "../mcp-apps/mcp-apps.js";
import {
  PUBLISH_REPLY_FILE_TOOL_NAME,
  REPLY_ARTIFACT_MCP_SERVER_NAME,
} from "../artifacts/reply-artifacts.js";
import { createSeenNotifyDestinationCache } from "../delivery/seen-conversations.js";
import { compactionPreviewCredentialDirectory, startTuiAdapter } from "@mono-agent/channel-operator";
import * as sharedBrowser from "../request-tools/shared-browser.js";
import type { MonoAgentConfig } from "@mono-agent/config";
import {
  agentRootLeasePath,
  acquireAgentRootOwnership,
  type AgentRootOwnership,
} from "../durable-state/agent-root-coordinator.js";
import {
  loadProcessJobsRootRegistryProtection,
  registerProcessJobsRoot,
  type ProcessJobsRootRegistrySnapshot,
} from "../process-jobs/process-jobs-root-registry.js";
import { resolveProcessJobsProtectionPosture } from "../process-jobs/process-jobs-protection.js";

const processIdentity = vi.hoisted(() => ({
  current: {
    schema: "mono-agent.process-incarnation.v1" as const,
    bootSessionId: "test-boot",
    processStartId: "vitest-responder",
  },
}));

vi.mock("@mono-agent/conversation/process-incarnation", async (importOriginal) => ({
  ...await importOriginal<typeof import("@mono-agent/conversation/process-incarnation")>(),
  currentProcessIncarnation: async () => processIdentity.current,
  isSameProcessIncarnation: () => true,
  isProcessIncarnationLive: () => true,
}));

const tempDirs: string[] = [];
const rootOwnerships: Array<{ ownership: AgentRootOwnership; leasePath: string }> = [];

afterEach(async () => {
  const held = rootOwnerships.splice(0);
  for (const { ownership } of held) ownership.release();
  await Promise.all(held.map(async ({ leasePath }) => {
    await vi.waitFor(async () => {
      await expect(lstat(leasePath)).rejects.toMatchObject({ code: "ENOENT" });
    }, { timeout: 2_000, interval: 10 });
  }));
  await Promise.all(tempDirs.splice(0).map(async (dir) => await rm(dir, { recursive: true, force: true })));
});

describe("reply artifact responder composition", () => {
  it("does not reserve MCP App audit storage when MCP Apps are disabled", () => {
    expect(replyArtifactStorageMaxBytesForMcpApps(false)).toBe(DEFAULT_REPLY_FILE_STORAGE_MAX_BYTES);
    expect(replyArtifactStorageMaxBytesForMcpApps(true)).toBe(
      DEFAULT_REPLY_FILE_STORAGE_MAX_BYTES - DEFAULT_MCP_APP_AUDIT_STORAGE_MAX_BYTES,
    );
    expect(replyArtifactStorageMaxBytesForMcpApps(false, 4096)).toBe(4096);
    expect(replyArtifactStorageMaxBytesForMcpApps(true, 2_097_152)).toBe(1_048_576);
    expect(replyArtifactStorageMaxBytesForMcpApps(true, "unlimited")).toBe("unlimited");
    expect(() => replyArtifactStorageMaxBytesForMcpApps(true, 1_048_576)).toThrow(/audit reserve/);
  });

  it("refuses every configured host-private root, including relocated durable history", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "agent-app-responder-private-roots-"));
    tempDirs.push(workspace);
    const privateSentinel = "composition-host-private-sentinel";
    const artifactDir = join(workspace, "data", "artifacts");
    const historyRoot = resolve(artifactDir, "..", "history");
    const canonicalConfigPath = join(workspace, "host-j", "source.txt");
    const configReadPath = join(workspace, "host-k", "source.txt");
    const identityPath = join(workspace, "host-a", "info.txt");
    const soulPath = join(workspace, "host-b", "tone.txt");
    const skillsRoot = join(workspace, "host-c");
    const memoryPath = join(workspace, "host-d", "knowledge.txt");
    const mcpConfigPath = join(workspace, "host-e", "tooling.json");
    const piAuthPath = join(workspace, "host-f", "provider-access.json");
    const sessionsRoot = join(workspace, "host-g");
    const traceRegistryDir = join(workspace, "host-h");
    const globalTraceRegistryDir = join(workspace, "fixture-global-registry");
    const continuationStateDir = join(workspace, "host-i");
    const processJobsStateDir = join(workspace, "host-l");
    const historyCandidate = join(historyRoot, "host-data.txt");
    const authorizedFilePath = join(workspace, "exports", "ordinary-report.txt");
    const authorizedFileContents = "composition-authorized-public-content";
    const candidates = [
      { label: "artifact root", path: join(artifactDir, "host-data.txt") },
      { label: "derived attachments", path: join(artifactDir, "attachments", "host-data.txt") },
      { label: "derived outbound other run", path: join(artifactDir, "outbound", "not-current", "host-data.txt") },
      { label: "derived history", path: historyCandidate },
      { label: "cwd state", path: join(workspace, ".mono-agent", "host-data.txt") },
      { label: "canonical config", path: canonicalConfigPath },
      { label: "read config", path: configReadPath },
      { label: "identity", path: identityPath },
      { label: "soul", path: soulPath },
      { label: "skills", path: join(skillsRoot, "host-data.txt") },
      { label: "memory", path: memoryPath },
      { label: "MCP config", path: mcpConfigPath },
      { label: "Pi auth", path: piAuthPath },
      { label: "provider sessions", path: join(sessionsRoot, "host-data.txt") },
      { label: "trace registry", path: join(traceRegistryDir, "host-data.txt") },
      { label: "continuation state", path: join(continuationStateDir, "host-data.txt") },
      { label: "process-job state", path: join(processJobsStateDir, "host-data.txt") },
    ] as const;
    await Promise.all([...new Set([...candidates.map(({ path }) => dirname(path)), dirname(authorizedFilePath)])]
      .map(async (dir) => await mkdir(dir, { recursive: true })));
    await chmod(historyRoot, 0o700);

    const rawConfig = {
      agent: { name: privateSentinel },
      runtime: { session: { root: "./host-g" },  model: "openai-codex:gpt-5.5", workspace: "." },
      providers: {
        piAuthPath: "./host-f/provider-access.json",
        piNative: {},
      },
      context: {
        identityPath: "./host-a/info.txt",
        soulPath: "./host-b/tone.txt",
        skillsRoot: "./host-c",
        selectedSkills: [],
      },
      memory: { mode: "lite", path: "./host-d/knowledge.txt", writeMode: "disabled" },
      tools: {
        allowedTools: [PUBLISH_REPLY_FILE_TOOL_NAME],
        disallowedTools: [],
        mcpConfigPath: "./host-e/tooling.json",
      },
      artifacts: { dir: "./data/artifacts" },
      traceability: { registryDir: "./host-h", globalDiscovery: false },
      continuations: { enabled: false, stateDir: "./host-i" },
      processJobs: { enabled: false, stateDir: "./host-l" },
    };
    const serializedConfig = `${JSON.stringify(rawConfig, null, 2)}\n`;
    await Promise.all([
      writeFile(canonicalConfigPath, serializedConfig),
      writeFile(configReadPath, serializedConfig),
      writeFile(identityPath, privateSentinel),
      writeFile(soulPath, privateSentinel),
      writeFile(join(skillsRoot, "host-data.txt"), privateSentinel),
      writeFile(memoryPath, privateSentinel),
      writeFile(mcpConfigPath, '{"mcpServers":{}}\n'),
      writeFile(piAuthPath, privateSentinel),
      writeFile(join(sessionsRoot, "host-data.txt"), privateSentinel),
      writeFile(join(traceRegistryDir, "host-data.txt"), privateSentinel),
      writeFile(join(continuationStateDir, "host-data.txt"), privateSentinel),
      writeFile(join(processJobsStateDir, "host-data.txt"), privateSentinel),
      writeFile(join(artifactDir, "host-data.txt"), privateSentinel),
      writeFile(join(artifactDir, "attachments", "host-data.txt"), privateSentinel),
      writeFile(join(artifactDir, "outbound", "not-current", "host-data.txt"), privateSentinel),
      writeFile(historyCandidate, privateSentinel),
      writeFile(join(workspace, ".mono-agent", "host-data.txt"), privateSentinel),
      writeFile(authorizedFilePath, authorizedFileContents),
    ]);

    const coreConfig = await loadAppCoreConfig({ cwd: workspace, configPath: configReadPath, env: {} });
    await chmod(processJobsStateDir, 0o700);
    const security = await controllerSecurity(
      workspace,
      coreConfig.runtime.workspace,
      processJobsStateDir,
    );
    expect(coreConfig.artifacts.dir).toBe(artifactDir);
    const publicationResults: Array<{ readonly label: string; readonly result: unknown }> = [];
    let authorizedPublicationResult: unknown;
    const sandboxEngine = {
      async isAvailable() { return true; },
      async prepareCommand(command: never) { return command; },
    };
    const sandboxEngineFor = vi.fn(() => sandboxEngine as never);
    let observedRuntimeOptions: RuntimeRunOptions | undefined;
    const runtime = {
      async run(_prompt: string, options: RuntimeRunOptions): Promise<RuntimeResult> {
        observedRuntimeOptions = options;
        const servers = options.mcpServers as Readonly<Record<string, { readonly url: string }>> | undefined;
        const spec = servers?.[REPLY_ARTIFACT_MCP_SERVER_NAME];
        if (spec === undefined) throw new Error("Reply artifact MCP server was not composed.");
        const client = new Client({ name: "private-root-composition-test", version: "1.0.0" });
        try {
          await client.connect(new StreamableHTTPClientTransport(new URL(spec.url)) as never);
          for (const candidate of candidates) {
            publicationResults.push({
              label: candidate.label,
              result: await client.callTool({
                name: PUBLISH_REPLY_FILE_TOOL_NAME,
                arguments: { path: candidate.path },
              }),
            });
          }
          authorizedPublicationResult = await client.callTool({
            name: PUBLISH_REPLY_FILE_TOOL_NAME,
            arguments: { path: authorizedFilePath },
          });
        } finally {
          await client.close().catch(() => undefined);
          // The history store permits only its own inventory. Remove this
          // harmless probe before the responder appends the completed turn.
          await rm(historyCandidate, { force: true });
        }
        return { text: "composition complete" };
      },
      async disposeAllSessions() {},
    };
    const memory = {
      async load() { return undefined; },
      async persistCompletedTurn(turn: { runId: string; conversationId: string }) {
        return { id: turn.runId, runId: turn.runId, conversationId: turn.conversationId, source: "composition-test", bytesWritten: 0, admissionStatus: "admitted" as const };
      },
    };
    const controller: ResponderControllerPort = {
      cwd: workspace,
      configPath: canonicalConfigPath,
      configReadPath,
      env: { MONO_AGENT_GLOBAL_TRACE_REGISTRY_DIR: globalTraceRegistryDir },
      logger: undefined,
      runtime,
      activeRuntimes: [],
      interactionBridge: undefined,
      continuationService: undefined,
      processJobsService: {
        settings: { stateDir: processJobsStateDir, maxChainDepth: 4 },
        controller: vi.fn(),
      } as never,
      processJobsStateDir,
      agentRootOwnership: security.ownership,
      processJobsRegistry: security.registry,
      seenNotifyDestinations: createSeenNotifyDestinationCache(),
      sandboxEngineFor,
      memoryStore: async () => memory as never,
      ensureSharedMemoryRetrieval: () => undefined,
      reportMemoryRecallStatus: () => false,
      adapterSendToolsRuntimeOptions: async () => ({ blockingToolNames: [] }),
      requestModelOverrideRuntimeOptions: () => ({
        extension: async () => ({ runtimeOptions: {}, cleanup: async () => {} }),
        compactionEndpoint: async () => ({}),
        targetsDirectOpenCode: () => false,
        targetsUnsupportedHistoryTool: () => false,
        targetsPiNative: () => true,
        targetsProcessJobsPiNative: () => true,
      }),
      buildRuntimeForModel: () => () => runtime,
      observabilityContext: async () => ({ sourceId: "fixture-private-roots" }),
      recordSessionEvent() {},
    };

    // Observe the policy at the Browser extension boundary of real responder
    // composition. This Telegram fixture never opens a browser session.
    const createBrowser = vi.spyOn(sharedBrowser, "createSharedBrowserRuntimeExtension");
    let browserOptions: Parameters<typeof sharedBrowser.createSharedBrowserRuntimeExtension>[0] | undefined;
    const responder = await buildResponder(controller, coreConfig, "telegram").finally(() => {
      browserOptions = createBrowser.mock.lastCall?.[0];
      createBrowser.mockRestore();
    });
    expect(browserReadinessFor(responder, "fixture-private-roots")).toBeUndefined();
    expect(browserIntentFor(responder, "fixture-private-roots")).toBeUndefined();
    const response = await responder.respond({
      conversationId: "composition-private-roots",
      text: "Try every configured private path.",
      abortSignal: new AbortController().signal,
    }, { append: async () => {} }).finally(async () => {
      await (responder as { dispose?: () => Promise<void> }).dispose?.();
    });
    const canonicalProcessJobsStateDir = await realpath(processJobsStateDir);

    expect(browserOptions).toMatchObject({
      sandboxEngine,
      sandboxPolicy: {
        mode: "native",
        network: { mode: "all", allowlist: [] },
        fallback: "fail-closed",
        protectedRoots: expect.arrayContaining([
          canonicalProcessJobsStateDir,
          compactionPreviewCredentialDirectory(traceRegistryDir),
          compactionPreviewCredentialDirectory(globalTraceRegistryDir),
        ]),
      },
    });
    expect(publicationResults.map(({ label }) => label)).toEqual(candidates.map(({ label }) => label));
    expect(observedRuntimeOptions?.sandboxEngine).toBe(sandboxEngine);
    expect(observedRuntimeOptions?.sandboxPolicy).toMatchObject({
      mode: "native",
      network: { mode: "all" },
      protectedRoots: expect.arrayContaining([canonicalProcessJobsStateDir]),
    });
    expect(sandboxEngineFor).toHaveBeenCalledWith(expect.objectContaining({
      sandbox: expect.objectContaining({
        mode: "native",
        network: { mode: "all", allowlist: [] },
        protectedRoots: expect.arrayContaining([canonicalProcessJobsStateDir]),
      }),
    }));
    for (const { result } of publicationResults) {
      expect(result).toMatchObject({
        isError: true,
        structuredContent: { published: false, code: "artifact_publish_failed" },
      });
    }
    const failures = response.parts?.filter((part) => part.type === "failure") ?? [];
    expect(failures).toHaveLength(candidates.length);
    expect(failures.every((part) => part.code === "artifact_publish_failed")).toBe(true);
    expect(authorizedPublicationResult).toMatchObject({
      structuredContent: {
        published: true,
        attachmentId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f-]{27,35}$/u),
      },
    });
    const attachmentId = (authorizedPublicationResult as {
      structuredContent: { attachmentId: string };
    }).structuredContent.attachmentId;
    expect(response.parts).toHaveLength(candidates.length + 1);
    expect(response.parts?.filter((part) => part.type === "attachment")).toEqual([
      expect.objectContaining({
        type: "attachment",
        id: attachmentId,
        reference: { scheme: "mono-agent-artifact", id: attachmentId },
      }),
    ]);
    await expect(readFile(join(artifactDir, "reply-files", attachmentId, "content"), "utf8"))
      .resolves.toBe(authorizedFileContents);
    const serializedOutbound = JSON.stringify({
      publicationResults,
      authorizedPublicationResult,
      parts: response.parts,
    });
    expect(serializedOutbound).not.toContain(privateSentinel);
    expect(serializedOutbound).not.toContain(authorizedFileContents);
    expect(serializedOutbound).not.toContain(authorizedFilePath);
    for (const candidate of candidates) expect(serializedOutbound).not.toContain(candidate.path);
  });
});

const PI_ROUTE = "openai-codex:gpt-5.6-sol";
const PI_FALLBACK_ROUTE = "ollama:qwen3:8b";
describe("process-job mixed fallback route guard", () => {
  it("binds readiness only to the final responder with the matching TUI source", async () => {
    const fixture = await createRouteGuardFixture(PI_ROUTE, undefined, "none", true, false, false, true);
    try {
      const operator = browserReadinessFor(fixture.responder, "browser-agent");
      expect(browserIntentFor(fixture.responder, "browser-agent")).toBeDefined();
      expect(browserIntentFor(fixture.responder, "another-agent")).toBeUndefined();
      expect(browserIntentFor({ ...fixture.responder }, "browser-agent")).toBeUndefined();
      expect(await operator?.check(new AbortController().signal)).toMatchObject({
        cli: { state: "not_checked" }, policy: { browser: false, commands: false },
      });
      expect(browserReadinessFor(fixture.responder, "another-agent")).toBeUndefined();
      expect(browserReadinessFor({ ...fixture.responder }, "browser-agent")).toBeUndefined();
    } finally { await fixture.dispose(); }
  });
  it("checks binding before inference through real operator, app and harness; the next plain turn loses browser access", async () => {
    const dir = trustedTestScratch("browser-app-");
    tempDirs.push(dir);
    const command = join(dir, "browser");
    await writeFile(command, "#!/bin/sh\ntest \"$1\" = --version && echo 'agent-browser 0.33.1'\n", { mode: 0o700 });
    const fixture = await createRouteGuardFixture(PI_ROUTE, undefined, "none", true, false, true, true, command);
    const sourceId = "browser-agent";
    const verify = vi.fn(async (scope: { turnId: string }, phase: string) => {
      if (scope.turnId === "refused" && phase === "bind") throw new Error("private");
    });
    const adapter = await startTuiAdapter({ port: 0, responder: fixture.responder, browserIntent: browserTurnOperator(sourceId, verify) });
    try {
      const info = await (await fetch(adapter.infoUrl)).json() as { capabilities: { browserIntent: { instance: string } } };
      const { instance } = info.capabilities.browserIntent;
      const send = async (turnId: string) => {
        const positive = turnId !== "plain";
        const response = await fetch(positive ? `${adapter.baseUrl}/v1/browser/turns` : adapter.turnsUrl, {
          method: "POST", headers: { "content-type": "application/json", ...(positive ? { "X-Mono-Browser-Instance": instance } : {}) },
          body: JSON.stringify({ client: "web", conversationId: "web:thread1abcdef", text: "Check the shop",
            ...(positive ? { browserIntent: { version: 1, sourceId, instance, mode: "isolated", dispatchId: turnId[0]!.repeat(43) } } : {}),
            metadata: { web: { threadId: "thread1abcdef", turnId, userMessageId: `message-${turnId}`, ownerText: "Check the shop",
              sharedBrowser: positive ? { schema: 2, mode: "isolated" } : { schema: 1 } } } }),
        });
        return response.text();
      };
      const refused = await send("refused");
      expect(refused).toContain("browser_binding_failed");
      expect(refused).not.toContain("private");
      expect(fixture.providerRunCounts).toEqual([0]);
      expect(await send("positive")).toContain('"kind":"finish"');
      expect(fixture.routeRunOptions[0]?.mcpServers).toHaveProperty(sharedBrowser.SHARED_BROWSER_MCP_SERVER_NAME);
      expect(await send("plain")).toContain('"kind":"finish"');
      expect(fixture.providerRunCounts).toEqual([2]);
      expect(fixture.routeRunOptions[1]?.mcpServers ?? {}).not.toHaveProperty(sharedBrowser.SHARED_BROWSER_MCP_SERVER_NAME);
      for (const options of fixture.routeRunOptions) expect(options.toolEnvironment).toBeUndefined();
      expect(verify.mock.calls.map(call => call[1])).toEqual(["claim", "bind", "claim", "bind"]);
    } finally { await adapter.stop(); await fixture.dispose(); }
  });
  it("selects the same model-owned endpoint block for promptless compaction as for a web turn", async () => {
    const baseModel = parseMonoRuntimeModelReference("openai:gpt-4.1");
    const model = "anthropic:claude-sonnet-4-6";
    const selection = createRequestModelOverrideRuntimeOptions({} as ResponderControllerPort, {
      runtime: { model: baseModel },
    } as Parameters<typeof createRequestModelOverrideRuntimeOptions>[1]);
    const turn = await selection.extension({ request: { metadata: { web: { model } } } } as never);
    const compact = await selection.compactionEndpoint(model);
    expect(compact).toMatchObject({
      customProvider: turn.runtimeOptions?.customProvider,
      customModel: turn.runtimeOptions?.customModel,
      modelCapabilities: turn.runtimeOptions?.modelCapabilities,
      isPrivateProvider: turn.runtimeOptions?.isPrivateProvider,
    });
    expect(compact.customProvider).toBeNull();
  });
  it("keeps degraded all-Pi fallback turns protected without exposing a controller", async () => {
    const fixture = await createRouteGuardFixture(PI_ROUTE, PI_FALLBACK_ROUTE, "degraded");
    try {
      const response = await fixture.responder.respond({
        conversationId: "slack:C1:1.1",
        text: "exercise protected fallback",
        abortSignal: new AbortController().signal,
      }, { append: async () => {} });

      expect(response.text).toContain("fallback route completed");
      expect(fixture.providerRunCounts).toEqual([1, 1]);
      expect(fixture.routeRunOptions).toHaveLength(2);
      for (const options of fixture.routeRunOptions) {
        expect(options.sandboxEngine).toBe(fixture.sandboxEngine);
        expect(options.processJobs).toBeUndefined();
        expect(options.sandboxPolicy).toMatchObject({
          mode: "native",
          fallback: "fail-closed",
          unsafeAllowHostProcess: false,
          readableRoots: [fixture.workspace],
        });
        expect(options.sandboxPolicy?.protectedRoots).toContain(fixture.processJobsStateDir);
        expect(options.sandboxPolicy?.protectedRoots).not.toContain(dirname(fixture.processJobsStateDir));
        expect(options.sandboxPolicy?.protectedRoots).not.toContain(dirname(fixture.siblingFile));
      }
      expect(relative(fixture.processJobsStateDir, fixture.siblingFile)).toMatch(/^\.\./u);
      expect(await readFile(fixture.siblingFile, "utf8")).toBe("normal sibling remains readable");
    } finally {
      await fixture.dispose();
    }
  });

  it.each([false, true])("keeps inactive off/omitted execution unwrapped (off=%s)", async (off) => {
    const fixture = await createRouteGuardFixture(PI_ROUTE, PI_FALLBACK_ROUTE, "none", false, false, off);
    try {
      await fixture.responder.respond({ conversationId: "slack:C1:host", text: "hello",
        abortSignal: new AbortController().signal }, { append: async () => {} });
      expect(fixture.sandboxEngineFor).not.toHaveBeenCalled();
      expect(fixture.routeRunOptions.length).toBeGreaterThan(0);
      for (const options of [...fixture.routeRunOptions, ...fixture.routeToolOptions]) {
        expect(options.sandboxPolicy?.mode).not.toBe("native");
        expect(options.sandboxPolicy?.protectedRoots ?? []).toEqual([]);
        expect(options.sandboxEngine).toBeUndefined();
      }
    } finally { await fixture.dispose(); }
  });

  it("keeps the full app responder and routed harness unprotected in validated unsafe posture", async () => {
    const fixture = await createRouteGuardFixture(
      PI_ROUTE,
      PI_FALLBACK_ROUTE,
      "live",
      true,
      true,
    );
    try {
      const response = await fixture.responder.respond({
        conversationId: "slack:C1:unsafe",
        text: "exercise trusted host tools",
        abortSignal: new AbortController().signal,
      }, { append: async () => {} });
      expect(response.text).toContain("fallback route completed");

      expect(fixture.providerRunCounts).toEqual([1, 1]);
      expect(fixture.sandboxEngineFor).not.toHaveBeenCalled();
      for (const options of fixture.routeRunOptions) {
        expect(options.sandboxEngine).toBeUndefined();
        expect(options.sandboxPolicy).toMatchObject({ mode: "off" });
        expect(options.sandboxPolicy?.protectedRoots ?? []).toHaveLength(0);
      }
      for (const options of fixture.routeToolOptions) {
        expect(options.sandboxEngine).toBeUndefined();
        expect(options.sandboxPolicy?.protectedRoots ?? []).toHaveLength(0);
      }
    } finally {
      await fixture.dispose();
    }
  });

  it("fails a degraded session turn before providers when the sandbox engine is unavailable", async () => {
    const fixture = await createRouteGuardFixture(
      PI_ROUTE,
      PI_FALLBACK_ROUTE,
      "degraded",
      false,
    );
    try {
      await expect(fixture.responder.respond({
        conversationId: "slack:C1:1.1",
        text: "do not invoke a provider without protection",
        abortSignal: new AbortController().signal,
      }, { append: async () => {} })).rejects.toThrow(
        "Process-job private state protection is unavailable.",
      );
      expect(fixture.providerRunCounts).toEqual([0, 0]);
    } finally {
      await fixture.dispose();
    }
  });

});

async function createRouteGuardFixture(
  primaryReference: string,
  fallbackReference: string | undefined,
  processJobsMode: "live" | "degraded" | "none",
  sandboxEngineAvailable = true,
  unsafe = false,
  off = false,
  tui = false,
  browserCommand?: string,
): Promise<{
  readonly responder: Awaited<ReturnType<typeof buildResponder>>;
  readonly providerRunCounts: readonly number[];
  readonly routeRunOptions: readonly RuntimeRunOptions[];
  readonly routeToolOptions: readonly RuntimeRunOptions[];
  readonly sandboxEngine: object;
  readonly sandboxEngineFor: ReturnType<typeof vi.fn>;
  readonly workspace: string;
  readonly processJobsStateDir: string;
  readonly siblingFile: string;
  readonly dispose: () => Promise<void>;
}> {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "agent-app-process-job-route-guard-")));
  tempDirs.push(workspace);
  const configPath = join(workspace, "mono-agent.config.json");
  const processJobsStateDir = join(workspace, ".mono-agent", "process-jobs");
  const siblingFile = join(workspace, ".mono-agent", "attachments", "sibling.txt");
  await Promise.all([
    mkdir(processJobsStateDir, { recursive: true, mode: 0o700 }),
    mkdir(dirname(siblingFile), { recursive: true }),
    mkdir(join(workspace, "artifacts"), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(join(workspace, "IDENTITY.md"), "Route guard integration test"),
    writeFile(join(workspace, "SOUL.md"), "Keep routing deterministic"),
    writeFile(siblingFile, "normal sibling remains readable"),
  ]);
  await writeFile(configPath, `${JSON.stringify({
    agent: { name: "process-job-route-guard" },
    runtime: {
      // Static agent JSON deliberately rejects ACP. The loaded result is
      // replaced below through the app's programmatic config seam so this one
      // integration matrix can cover ACP without weakening config validation.
      model: PI_ROUTE,
      ...(fallbackReference === undefined ? {} : { fallbacks: [{ model: fallbackReference }] }),
      retry: { primaryAttempts: 1, backoffMs: 0, maxBackoffMs: 0 },
      workspace: ".",
    },
    context: {
      identityPath: "./IDENTITY.md",
      soulPath: "./SOUL.md",
      selectedSkills: [],
    },
    tools: browserCommand ? { allowedTools: ["Browser", "Exec"], disallowedTools: [], web: { fetch: { browserCommand } } }
      : { allowedTools: [], disallowedTools: [] },
    artifacts: { dir: "./artifacts" },
    continuations: { enabled: false },
    processJobs: {
      enabled: processJobsMode !== "none",
      stateDir: ".mono-agent/process-jobs",
      ...(unsafe ? { unsafeAllowUnprotectedState: true } : {}),
    },
    ...(unsafe || off ? { sandbox: { mode: "off" } } : {}),
  }, null, 2)}\n`);
  const loadedConfig = await loadAppCoreConfig({ cwd: workspace, configPath, env: {} });
  const primaryModel = parseMonoRuntimeModelReference(primaryReference);
  const fallbackModel = fallbackReference === undefined
    ? undefined
    : parseMonoRuntimeModelReference(fallbackReference);
  const coreConfig = {
    ...loadedConfig,
    runtime: {
      ...loadedConfig.runtime,
      model: primaryModel,
      fallbacks: fallbackModel === undefined ? [] : [{ model: fallbackModel }],
    },
  };
  const security = await controllerSecurity(
    workspace,
    coreConfig.runtime.workspace,
    processJobsMode === "none" ? undefined : processJobsStateDir,
  );
  const routes = [
    coreConfig.runtime.model,
    coreConfig.runtime.fallbacks?.[0]?.model,
  ].filter((route): route is RuntimeModelReference => route !== undefined);
  expect(routes).toHaveLength(fallbackModel === undefined ? 1 : 2);
  const providerRunCounts = routes.map(() => 0);
  const routeRunOptions: RuntimeRunOptions[] = [];
  const routeToolOptions: RuntimeRunOptions[] = [];
  const routeRuntimes = routes.map((_route, index): MonoRuntimeLike => ({
    configureTools(options) { routeToolOptions.push(options as RuntimeRunOptions); },
    async run(_systemPrompt: string, options: RuntimeRunOptions): Promise<RuntimeResult> {
      providerRunCounts[index] = (providerRunCounts[index] ?? 0) + 1;
      routeRunOptions.push(options);
      if (index === 0 && routes.length > 1) {
        return {
          text: null,
          error: "Connection error.",
          events: [],
          cancelled: false,
          usage: {},
          failureKind: "provider_unavailable",
        } as RuntimeResult;
      }
      return {
        text: "fallback route completed",
        events: [],
        cancelled: false,
        usage: {},
        failureKind: null,
      } as RuntimeResult;
    },
    async disposeAllSessions() {},
  }));
  const runtime = createMonoRuntime({
    fallbackChain: routes.map((model) => ({ model })),
    retry: { backoffMs: 0, maxBackoffMs: 0 },
    resolveAttempt: ({ attemptIndex }) => {
      const runtimeForAttempt = routeRuntimes[attemptIndex];
      return runtimeForAttempt === undefined ? undefined : { runtime: runtimeForAttempt };
    },
  });
  const memory = {
    async load() { return undefined; },
    async persistCompletedTurn(turn: { runId: string; conversationId: string }) {
      return { id: turn.runId, runId: turn.runId, conversationId: turn.conversationId, source: "route-guard-test", bytesWritten: 0, admissionStatus: "admitted" as const };
    },
  };
  const sandboxEngine = {
    id: "route-guard-test",
    async isAvailable() { return sandboxEngineAvailable; },
    async prepareCommand(command: unknown) { return command; },
  };
  const sandboxEngineFor = vi.fn(() => sandboxEngine as never);
  const processJobsProtectionPosture = resolveProcessJobsProtectionPosture({
    settings: {
      enabled: processJobsMode !== "none",
      unsafeAllowUnprotectedState: unsafe,
    },
    registry: security.registry,
    coreConfig,
  });
  const controller: ResponderControllerPort = {
    cwd: workspace,
    configPath,
    configReadPath: configPath,
    env: {},
    logger: undefined,
    runtime,
    activeRuntimes: [],
    interactionBridge: undefined,
    continuationService: undefined,
    processJobsService: processJobsMode === "live"
      ? {
          settings: { stateDir: processJobsStateDir, maxChainDepth: 4 },
          controller: vi.fn(),
        } as never
      : undefined,
    processJobsStateDir: processJobsMode === "none" ? undefined : processJobsStateDir,
    agentRootOwnership: security.ownership,
    processJobsRegistry: security.registry,
    processJobsProtectionPosture,
    seenNotifyDestinations: createSeenNotifyDestinationCache(),
    sandboxEngineFor,
    memoryStore: async () => memory as never,
    ensureSharedMemoryRetrieval: () => undefined,
    reportMemoryRecallStatus: () => false,
    adapterSendToolsRuntimeOptions: async () => ({ blockingToolNames: [] }),
    requestModelOverrideRuntimeOptions(coreConfigInput) {
      return createRequestModelOverrideRuntimeOptions(controller, coreConfigInput);
    },
    buildRuntimeForModel: () => () => runtime,
    observabilityContext: async () => tui ? { sourceId: "browser-agent" } : {},
    recordSessionEvent() {},
  };
  const responder = await buildResponder(controller, coreConfig, tui ? "tui" : "slack");
  return {
    responder,
    providerRunCounts,
    routeRunOptions,
    routeToolOptions,
    sandboxEngine,
    sandboxEngineFor,
    workspace,
    processJobsStateDir,
    siblingFile,
    dispose: async () => {
      await (responder as { dispose?: () => Promise<void> }).dispose?.();
    },
  };
}

it("compacts durable web conversations through the production responder composition and operator HTTP", async () => {
  const dir = await mkdtemp(join(tmpdir(), "compact-host-composition-"));
  tempDirs.push(dir);
  const identityPath = join(dir, "IDENTITY.md");
  await writeFile(identityPath, "You are a fictional test agent.");
  const primary = parseMonoRuntimeModelReference("openai-codex:gpt-5.5");
  const other = parseMonoRuntimeModelReference("openai-codex:gpt-5.4");
  const config: MonoAgentConfig = {
    runtime: { model: primary, fallbacks: [{ model: other }], workspace: dir,
      session: { root: join(dir, "pi"), mode: "continuous", idleTimeoutMs: 60_000, rollover: "daily",
        rolloverTimezone: "America/New_York", isolateProactive: true },
      compaction: { triggerRatio: 0.9, maxInputTokens: 300_000 } },
    providers: { piNative: {} },
    context: { identityPath, selectedSkills: [] },
    tools: { allowedTools: [], disallowedTools: [] },
    artifacts: { dir: join(dir, "artifacts"), retention: { maxAgeDays: 365, maxCount: 100, dryRun: false },
      memoryRetention: { maxAgeDays: 7, maxCount: 100, dryRun: false } },
    traceability: { registryDir: join(dir, "sources") },
  };
  const providerCalls: RuntimeRunOptions[] = [];
  const compactedSessions: string[] = [];
  const provider: MonoRuntimeLike = {
    configureTools() {},
    async run(_prompt, options): Promise<RuntimeResult> {
      providerCalls.push(options);
      const sessionId = (options.sessionId ?? options.providerAttributionSessionId) as string;
      if (options.manualCompaction === true) {
        compactedSessions.push(sessionId);
        return { providerSessionId: sessionId, manualCompaction: { status: "succeeded", trigger: "manual",
          operationId: `compact-${compactedSessions.length}`, tokensBefore: 1000, tokensAfter: 300,
          tokenCountsExact: false } } as RuntimeResult;
      }
      return { text: "fictional answer", providerSessionId: sessionId };
    },
    async syncSession() { return true; },
    async refreshSession() {},
    async retireDurableSession() {},
    async invalidateSession() { return true; },
    async disposeSession() { return true; },
  };
  const router = (model: RuntimeModelReference, withFallback: boolean): MonoRuntimeLike => {
    const routed = createMonoRuntime({ fallbackChain: [{ model }, ...(withFallback ? [{ model: other }] : [])],
      resolveAttempt: () => ({ runtime: provider }) });
    // Custom route ownership is not certified by the default inner matcher.
    // Method presence alone must not opt this scripted provider into P2.
    return { ...routed,
    // The scripted provider is the durable session owner; the router's
    // default inner runtime has no knowledge of this test's provider handle.
    syncSession: provider.syncSession!.bind(provider),
    refreshSession: provider.refreshSession!.bind(provider),
    retireDurableSession: provider.retireDurableSession!.bind(provider),
    invalidateSession: provider.invalidateSession!.bind(provider),
    };
  };
  const runtime = router(primary, true);
  const security = await controllerSecurity(dir, dir);
  const controller: ResponderControllerPort = {
    cwd: dir, configPath: join(dir, "mono-agent.config.json"), configReadPath: join(dir, "mono-agent.config.json"),
    env: {}, logger: undefined, runtime, activeRuntimes: [], interactionBridge: undefined,
    continuationService: undefined, processJobsService: undefined, processJobsStateDir: undefined,
    agentRootOwnership: security.ownership, processJobsRegistry: security.registry,
    seenNotifyDestinations: createSeenNotifyDestinationCache(), sandboxEngineFor: () => undefined,
    memoryStore: async () => ({ load: async () => undefined,
      persistCompletedTurn: async (turn: { runId: string; conversationId: string }) => ({
        id: turn.runId, runId: turn.runId, conversationId: turn.conversationId,
        source: "test", bytesWritten: 0, admissionStatus: "admitted" as const,
      }) }) as never,
    ensureSharedMemoryRetrieval: () => undefined, reportMemoryRecallStatus: () => false,
    adapterSendToolsRuntimeOptions: async () => ({ blockingToolNames: [] }),
    requestModelOverrideRuntimeOptions: () => ({
      extension: async ({ request }) => {
        const selected = (request.metadata?.web as { model?: string } | undefined)?.model;
        return { runtimeOptions: selected === undefined ? {} : { model: parseMonoRuntimeModelReference(selected) },
          cleanup: async () => {} };
      },
      compactionEndpoint: async () => ({}), targetsProcessJobsPiNative: () => true,
    }),
    buildRuntimeForModel: () => (model) => router(model, false),
    observabilityContext: async () => ({}), recordSessionEvent() {},
  };
  let responder: Awaited<ReturnType<typeof buildResponder>> | undefined;
  let operator: Awaited<ReturnType<typeof startTuiAdapter>> | undefined;
  try {
    responder = await buildResponder(controller, config, "tui");
    operator = await startTuiAdapter({ host: "127.0.0.1", port: 0, responder });
    for (const [index, model] of [undefined, primary.reference, other.reference].entries()) {
      const id = `web:fictional-${index}`;
      const response = await responder.respond({ conversationId: id, text: "A fictional turn",
        abortSignal: new AbortController().signal,
        ...(model === undefined ? {} : { metadata: { web: { model } } }),
      }, { append: async () => {} });
      expect(response.text).toBe("fictional answer");
      const turn = providerCalls.at(-1);
      expect(turn?.model?.reference).toBe(model ?? primary.reference);
      // The per-agent compaction ceiling reaches every routed turn unchanged.
      expect(turn?.compaction).toMatchObject({ triggerRatio: 0.9, maxInputTokens: 300_000 });
      const url = `${operator.baseUrl}/v1/conversations/${encodeURIComponent(id)}/compact`;
      const compacted = await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(model === undefined ? {} : { model }) });
      expect(compacted.status).toBe(200);
      expect(await compacted.json()).toMatchObject({ status: "succeeded", trigger: "manual",
        tokensBefore: 1000, tokensAfter: 300 });
      expect(compactedSessions.at(-1)).toBe(turn?.providerAttributionSessionId);
      expect(providerCalls.at(-1)?.manualCompaction).toBe(true);
    }
  } finally {
    await operator?.stop();
    await (responder as { dispose?: () => Promise<void> } | undefined)?.dispose?.();
  }
});

async function controllerSecurity(
  agentRoot: string,
  workspace: string,
  stateDir?: string,
): Promise<{
  ownership: AgentRootOwnership;
  registry: ProcessJobsRootRegistrySnapshot;
}> {
  const home = await mkdtemp(join(tmpdir(), "mono-agent-responder-owner-"));
  tempDirs.push(home);
  const ownership = await acquireAgentRootOwnership(agentRoot, { homeDir: home });
  rootOwnerships.push({
    ownership,
    leasePath: agentRootLeasePath(ownership.agentRoot, home),
  });
  let registry = await loadProcessJobsRootRegistryProtection(ownership.agentRoot, workspace);
  ownership.coordinator.synchronizeGeneration(registry.generation);
  if (stateDir !== undefined) {
    const canonicalStateDir = await realpath(stateDir);
    const registration = await registerProcessJobsRoot({
      agentRoot: ownership.agentRoot,
      workspace,
      stateDir: canonicalStateDir,
      coordinator: ownership.coordinator,
    });
    registry = registration.snapshot;
  }
  return { ownership, registry };
}


it("registers only History in the app controller", async () => {
  const dir = await mkdtemp(join(tmpdir(), "controller-history-mode-")); tempDirs.push(dir);
  await writeFile(join(dir, "IDENTITY.md"), "Fictional history fixture.");
  const config = resolveJsonMonoAgentConfig({ cwd: dir, json: { runtime: { model: "openai-codex:gpt-5.5", session: { mode: "per-message", rollover: "daily" } },
    context: { identityPath: "IDENTITY.md" }, tools: {}, artifacts: { dir: join(dir, "artifacts") } } });
  const oldBinding = { conversationId: "tui:fictional#2026-05-17", logicalConversationId: "tui:fictional", runId: "old-dated", isolated: false };
  const writer = await ToolHistoryWriter.open({ root: join(dir, "history"), persistenceCeilingMs: 5000 });
  try {
    await writer.persist(oldBinding, { phase: "invocation", toolCallId: "fictional-read", toolName: "Read", arguments: { file_path: "fiction.txt" } });
    await writer.persist(oldBinding, { phase: "result", toolCallId: "fictional-read", state: "success", content: "Fictional earlier dated result." });
    await writer.finishRun(oldBinding, "completed");
  } finally { await writer.close(); }
  const recorder = createJsonlRunRecorder({ artifactDir: config.artifacts.dir, conversationId: oldBinding.conversationId, runId: oldBinding.runId, userInput: "Fictional earlier dated work." });
  await recorder.finish({ text: "Fictional completed work." });
  const security = await controllerSecurity(dir, dir);
  let calls = 0;
  const runtime: MonoRuntimeLike = { configureTools() {}, async run(_prompt, options) {
    calls++;
    const servers = options.mcpServers as Record<string, { url: string }>;
    const actual = Object.keys(servers).filter(name => name.includes("history")).sort();
    expect(actual).toEqual(["mono-agent-history"]);
    const client = new Client({ name: "fictional-controller", version: "1" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(servers["mono-agent-history"]!.url)) as never);
      expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(["History"]);
      const body = (result: unknown): any => (result as any).structuredContent;
      const runs = body(await client.callTool({ name: "History", arguments: { scope: "runs" } }));
      const directRuns = body(await handleRunsHistoryRequest({ artifactDir: config.artifacts.dir, conversationId: "tui:fictional", runId: "current", rollover: "daily" }, {}));
      expect(runs.runs).toEqual(directRuns.runs);
      expect(runs.runs.map((run: any) => run.runId)).toEqual(["old-dated"]);
      const tools = body(await client.callTool({ name: "History", arguments: { scope: "tools" } }));
      const directTools = body(handleToolsHistoryRequest({ reader: new ToolHistoryReader(join(dir, "history")), conversationId: "tui:fictional", logicalConversationId: "tui:fictional", runId: "current" }, {}));
      expect(tools.items).toEqual(directTools.items);
      expect(tools.count).toBe(1);
    } finally { await client.close(); }
    return { text: "Fictional answer." };
  } };
  const controller: ResponderControllerPort = {
    cwd: dir, configPath: join(dir, "mono-agent.config.json"), configReadPath: join(dir, "mono-agent.config.json"), env: {}, logger: undefined,
    runtime, activeRuntimes: [], interactionBridge: undefined, continuationService: undefined, processJobsService: undefined, processJobsStateDir: undefined,
    agentRootOwnership: security.ownership, processJobsRegistry: security.registry, seenNotifyDestinations: createSeenNotifyDestinationCache(), sandboxEngineFor: () => undefined,
    memoryStore: async () => undefined, ensureSharedMemoryRetrieval: () => undefined, reportMemoryRecallStatus: () => false,
    adapterSendToolsRuntimeOptions: async () => ({ blockingToolNames: [] }), requestModelOverrideRuntimeOptions: () => ({ extension: async () => ({}), compactionEndpoint: async () => ({}), targetsProcessJobsPiNative: () => true }),
    buildRuntimeForModel: () => () => runtime, observabilityContext: async () => ({}), recordSessionEvent() {},
  };
  const responder = await buildResponder(controller, config, "tui");
  try {
    const result = await responder.respond({ conversationId: "tui:fictional", text: "Fictional history lookup.", abortSignal: new AbortController().signal }, { append: async () => {} });
    expect(result.text).toBe("Fictional answer."); expect(calls).toBe(1);
  } finally { await (responder as { dispose?: () => Promise<void> }).dispose?.(); }
});
