import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { AgentResponder } from "@mono-agent/contracts";
import type { TuiAdapterOptions, TuiAdapterStartResult } from "@mono-agent/channel-operator";

import { startChannel, type ChannelsControllerPort } from "../host/app-controller-channels.js";
import { createTuiChannelDriver } from "../channels/channels.js";
import type { ChannelDriver, ChannelStartInput, ChannelStatus } from "../channels/types.js";
import type { ProcessJobsServiceHandle } from "../process-jobs/process-jobs-service.js";

const fixtures: string[] = [];

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(async (path) => await rm(path, { recursive: true, force: true })));
});

describe("app channel capability composition", () => {
  it.each([false, true])("injects restart into the app-owned TUI regardless of obsolete keys (keyed=%s)", async (keyed) => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "mono-channel-provider-auth-")));
    fixtures.push(cwd);
    const configReadPath = join(cwd, "mono-agent.config.json");
    await writeFile(configReadPath, JSON.stringify({
      runtime: { model: "openai-codex:gpt-6.1-terra", workspace: "." },
      context: { identityPath: "./IDENTITY.md", selectedSkills: [] },
      tools: { allowedTools: [], disallowedTools: [] },
      artifacts: { dir: "./artifacts" },
    }));

    const durable = join(cwd, "durable.json");
    await writeFile(durable, await readFile(configReadPath));
    await writeFile(join(cwd, "IDENTITY.md"), "# Synthetic Agent\n");
    let captured: TuiAdapterOptions | undefined;
    const stop = vi.fn(async () => undefined);
    const driver = createTuiChannelDriver({
      adapterFactory: async (options): Promise<TuiAdapterStartResult> => {
        captured = options;
        return {
          url: "http://127.0.0.1:0",
          baseUrl: "http://127.0.0.1:0/gui",
          infoUrl: "http://127.0.0.1:0/gui/v1/info",
          turnsUrl: "http://127.0.0.1:0/gui/v1/turns",
          host: "127.0.0.1",
          port: 0,
          stop,
        };
      },
      discoverModels: async () => [],
      discoverProviders: async () => [],
    });
    const statuses = new Map<string, ChannelStatus>();
    const responder: AgentResponder = { respond: async () => ({}) };
    const controller: ChannelsControllerPort = {
      env: keyed ? { MONO_AGENT_TUI_API_KEY: "fixture-owner" } : {},
      cwd,
      configReadPath,
      configPath: durable,
      logger: undefined,
      drivers: [driver],
      driversById: new Map([[driver.id, driver]]),
      statuses,
      running: new Map(),
      channelStartGenerations: new Map(),
      startsInFlight: new Map(),
      stopped: false,
      traceabilityStatusValue: {} as never,
      processJobsService: undefined,
      processJobsDegradation: undefined,
      restartAuthority: {
        verify: async () => ({ supported: true }),
        accept: () => ({ kind: "accepted", operationId: "fixture" }),
        processIdentity: () => ({ pid: 17, startedAt: "boot" }),
        beginStop: () => undefined,
      },
      setStatus(channelId, channelStatus) {
        statuses.set(channelId, channelStatus);
        return channelStatus;
      },
      rememberSelectedSkills: () => undefined,
      ensureInteractionBridge: async () => undefined,
      ensureContinuationService: async () => undefined,
      buildResponder: async () => responder,
      notifyDestination: async () => ({ delivered: false }),
      listNotifyDestinations: async () => [],
      observabilityContext: async () => ({}),
      refreshTraceSource: async () => undefined,
      activeTransports: () => [],
    };

    try {
      await expect(startChannel(controller, driver, "test"))
        .resolves.toMatchObject({ kind: "running" });
      expect(captured?.providerAuth).toBeDefined();
      expect(captured).not.toHaveProperty("apiKey");
      expect(captured?.restart).toBe(controller.restartAuthority);
      expect(captured?.capabilityActions).toBeDefined();
      const before = await readFile(configReadPath);
      const actions = captured!.capabilityActions!;
      const p = await actions.preview({ action: "memory-lite", process: (await actions.read()).process });
      await actions.save({ action: p.action, process: p.process, expectedVersion: p.expectedVersion, confirmed: true });
      expect(JSON.parse(await readFile(durable, "utf8"))).toHaveProperty("memory.mode", "lite");
      expect(await readFile(configReadPath)).toEqual(before);
    } finally {
      await controller.running.get("tui")?.stop();
    }
    expect(stop).toHaveBeenCalledOnce();
  });

  it.each(["tui", "slack", "third-party"])(
    "does not pass process-job service authority through the generic %s driver path",
    async (id) => {
      const cwd = await mkdtemp(join(tmpdir(), "mono-channel-capability-"));
      fixtures.push(cwd);
      const configReadPath = join(cwd, "mono-agent.config.json");
      await writeFile(configReadPath, JSON.stringify({
        runtime: { model: "openai-codex:gpt-6.1-terra", workspace: "." },
        context: { identityPath: "./IDENTITY.md", selectedSkills: [] },
        tools: { allowedTools: [], disallowedTools: [] },
        artifacts: { dir: "./artifacts" },
      }));

      let captured: ChannelStartInput<unknown> | undefined;
      const driver: ChannelDriver = {
        id,
        label: id,
        loadConfig: async () => ({}),
        isConfigError: () => false,
        start: async (input) => {
          captured = input;
          return { summary: {}, stop: async () => undefined };
        },
      };
      const processJobsService = {
        operatorToken: "owner-token-must-not-leak",
        settings: { stateDir: join(cwd, "process-jobs") },
        health: { state: "healthy", quarantinedTransactions: 0 },
        list: vi.fn(async () => []),
        get: vi.fn(async () => undefined),
        cancel: vi.fn(async () => { throw new Error("must not run"); }),
      } as unknown as ProcessJobsServiceHandle;
      const statuses = new Map<string, ChannelStatus>();
      const responder: AgentResponder = { respond: async () => ({}) };
      const controller: ChannelsControllerPort = {
        env: {},
        cwd,
        configReadPath,
        configPath: configReadPath,
        logger: undefined,
        drivers: [driver],
        driversById: new Map([[id, driver]]),
        statuses,
        running: new Map(),
        channelStartGenerations: new Map(),
        startsInFlight: new Map(),
        stopped: false,
        traceabilityStatusValue: {} as never,
        processJobsService,
        processJobsDegradation: undefined,
        setStatus(channelId, status) {
          statuses.set(channelId, status);
          return status;
        },
        rememberSelectedSkills: () => undefined,
        ensureInteractionBridge: async () => undefined,
        ensureContinuationService: async () => undefined,
        buildResponder: async () => responder,
        notifyDestination: async () => ({ delivered: false }),
        listNotifyDestinations: async () => [],
        observabilityContext: async () => ({}),
        refreshTraceSource: async () => undefined,
        activeTransports: () => [],
      };

      await expect(startChannel(controller, driver, "test"))
        .resolves.toMatchObject({ kind: "running" });
      expect(captured).toBeDefined();
      expect(Reflect.has(captured!, "processJobs")).toBe(false);
      expect(Reflect.has(captured!, "capabilityActions")).toBe(false);
      expect(Object.values(captured!)).not.toContain(processJobsService);
      expect(JSON.stringify(captured)).not.toContain("owner-token-must-not-leak");
      expect(processJobsService.list).not.toHaveBeenCalled();
      expect(processJobsService.get).not.toHaveBeenCalled();
      expect(processJobsService.cancel).not.toHaveBeenCalled();
    },
  );
});

it.each([
  { allowed: ["Read", "Agent"], expected: { available: false, reason: "subagents-unconfigured", active: true } },
  { allowed: ["Read"], expected: { available: false, reason: "subagents-unconfigured", active: false } },
  { allowed: ["*"], expected: { available: false, reason: "subagents-unconfigured", active: true } },
])("reports subagents loaded-state evidence from the host config (allowed=$allowed)", async ({ allowed, expected }) => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "mono-channel-subagents-")));
  fixtures.push(cwd);
  const configReadPath = join(cwd, "mono-agent.config.json");
  const config = {
    runtime: { model: "openai-codex:gpt-6.1-terra", workspace: "." },
    context: { identityPath: "./IDENTITY.md", selectedSkills: [] },
    tools: { allowedTools: allowed, disallowedTools: [] },
    subagents: { enabled: true, definitions: { version: 2, profiles: [
      { name: "researcher", description: "A synthetic researcher.", prompt: "Synthetic instructions." },
    ] } },
    artifacts: { dir: "./artifacts" },
  };
  await writeFile(configReadPath, JSON.stringify(config));
  const durable = join(cwd, "durable.json");
  await writeFile(durable, JSON.stringify(config));
  await writeFile(join(cwd, "IDENTITY.md"), "# Synthetic Agent\n");
  let captured: TuiAdapterOptions | undefined;
  const driver = createTuiChannelDriver({
    adapterFactory: async (options): Promise<TuiAdapterStartResult> => {
      captured = options;
      return { url: "http://127.0.0.1:0", baseUrl: "http://127.0.0.1:0/gui", infoUrl: "http://127.0.0.1:0/gui/v1/info", turnsUrl: "http://127.0.0.1:0/gui/v1/turns", host: "127.0.0.1", port: 0, stop: async () => undefined };
    },
    discoverModels: async () => [],
    discoverProviders: async () => [],
  });
  const statuses = new Map<string, ChannelStatus>();
  const controller: ChannelsControllerPort = {
    env: {}, cwd, configReadPath, configPath: durable, logger: undefined,
    drivers: [driver], driversById: new Map([[driver.id, driver]]), statuses,
    running: new Map(), channelStartGenerations: new Map(), startsInFlight: new Map(),
    stopped: false, traceabilityStatusValue: {} as never, processJobsService: undefined, processJobsDegradation: undefined,
    restartAuthority: { verify: async () => ({ supported: true }), accept: () => ({ kind: "accepted", operationId: "fixture" }), processIdentity: () => ({ pid: 17, startedAt: "boot" }), beginStop: () => undefined },
    setStatus(channelId, channelStatus) { statuses.set(channelId, channelStatus); return channelStatus; },
    rememberSelectedSkills: () => undefined, ensureInteractionBridge: async () => undefined, ensureContinuationService: async () => undefined,
    buildResponder: async () => ({ respond: async () => ({}) }),
    notifyDestination: async () => ({ delivered: false }), listNotifyDestinations: async () => [],
    observabilityContext: async () => ({}), refreshTraceSource: async () => undefined, activeTransports: () => [],
  };
  try {
    await expect(startChannel(controller, driver, "test")).resolves.toMatchObject({ kind: "running" });
    const actions = captured!.capabilityActions!;
    const snapshot = await actions.read();
    expect(snapshot.actions.find((item) => item.id === "subagents-enable")).toMatchObject(expected);
  } finally {
    await controller.running.get("tui")?.stop();
  }
});
