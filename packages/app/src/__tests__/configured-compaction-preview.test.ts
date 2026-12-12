import { chmod, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { compactionPreviewCredentialDirectory } from "@mono-agent/channel-operator";
import { readCompactionPreviewCredential } from "@mono-agent/channel-operator/client";
import { createConversationResponder } from "@mono-agent/conversation";
import { registerTraceSource } from "@mono-agent/observability";
import { createMonoRuntime } from "@mono-agent/turn/host";
import { discoverOperatorAgents, startWebServer, type WebServerHandle } from "@mono-agent/web";
import { createTuiChannelDriver } from "../channels/drivers/tui.js";
import { createConfiguredConversationHarness } from "../composition/configured-agent.js";
import { startChannel, stopChannel, type ChannelsControllerPort } from "../host/app-controller-channels.js";

// Keep the app's mandatory owner leases inside this synthetic account.
let fixtureHome: string;
vi.mock("../host/account-home.js", () => ({ accountHomeDirectory: () => fixtureHome }));

it.skipIf(process.getuid === undefined)("discovers the configured preview owner and attests a real retained cut without ProcessJobs", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "fixture-configured-preview-")));
  fixtureHome = join(root, "home");
  const cwd = join(root, "agent"), registryDir = join(root, "registry"), staticDir = join(root, "static");
  const configPath = join(cwd, "mono-agent.config.json"), artifactDir = join(cwd, "artifacts");
  await Promise.all([fixtureHome, cwd, staticDir].map(path => mkdir(path, { mode: 0o700 })));
  await writeFile(join(staticDir, "index.html"), "<!doctype html><title>Synthetic console</title>");
  const config = {
    runtime: { model: "faux:base", workspace: ".", session: { mode: "continuous", root: "native", idleTimeoutMs: 60_000 },
      compaction: { enabled: false, keepRecentTokens: 4000, minSavingsTokens: 0 } },
    providers: { faux: { type: "openai_compat", baseUrl: "http://127.0.0.1:1/v1" } },
    context: { identityPath: "IDENTITY.md", selectedSkills: [] }, tools: { allowedTools: [] },
    artifacts: { dir: "artifacts" }, traceability: { registryDir, globalDiscovery: false }, processJobs: { enabled: false },
    tui: { host: "localhost", port: 0 },
  };
  await writeFile(configPath, JSON.stringify(config));
  await writeFile(join(cwd, "IDENTITY.md"), "You are a synthetic fixture.");
  const sourceId = "fixture-source", startedAt = new Date(performance.timeOrigin).toISOString();
  const trace = await registerTraceSource({ registryDir, artifactDir, sourceId, label: "Fixture source", pid: process.pid, startedAt });
  const faux = fauxProvider({ models: [{ id: "base", contextWindow: 100_000, maxTokens: 16_000 }], tokensPerSecond: 1000000 });
  const models = createModels(); models.setProvider(faux.provider);
  const saved = "Fictional checkpoint for /Users/fictional/private-design.txt";
  const bulk = "Fictional cobalt rectangle proposal. ".repeat(900);
  faux.setResponses([() => fauxAssistantMessage(bulk), () => fauxAssistantMessage(bulk),
    () => fauxAssistantMessage("Fictional confirmation."), () => fauxAssistantMessage(saved), () => fauxAssistantMessage(saved)]);
  const runtime = createMonoRuntime({ workspace: cwd });
  const driver = createTuiChannelDriver({ discoverModels: async () => [], discoverProviders: async () => [] });
  const env = { HOME: fixtureHome };
  const controller: ChannelsControllerPort = {
    env, cwd, configReadPath: configPath, configPath, logger: undefined, drivers: [driver], driversById: new Map([[driver.id, driver]]),
    statuses: new Map(), running: new Map(), channelStartGenerations: new Map(), startsInFlight: new Map(), stopped: false,
    traceabilityStatusValue: { kind: "running", sourceId, registryDir, artifactDir }, processJobsService: undefined, processJobsDegradation: undefined,
    setStatus(id, status) { this.statuses.set(id, status); return status; },
    rememberSelectedSkills: () => undefined, ensureInteractionBridge: async () => undefined, ensureContinuationService: async () => undefined,
    buildResponder: async (resolved) => createConversationResponder({ harness: await createConfiguredConversationHarness({ config: resolved, cwd, runtime,
      runtimeOptions: { piResolvedModel: faux.getModel(), piResolvedModels: models, compaction: config.runtime.compaction, effort: "none" } }) }),
    notifyDestination: async () => ({ delivered: false }), listNotifyDestinations: async () => [], observabilityContext: async () => ({ sourceId }),
    refreshTraceSource: async () => undefined, activeTransports: () => ["tui"],
  };
  const publish = async () => trace.update({ metadata: { channels: { tui: controller.statuses.get(driver.id)?.kind === "running"
    ? { kind: "running", ...controller.running.get(driver.id)?.summary } : { kind: "stopped" } } } });
  let web: WebServerHandle | undefined;
  let releasePreview: (() => void) | undefined;
  try {
    expect((await startChannel(controller, driver, "synthetic-preview")).kind).toBe("running");
    await publish();
    const discover = async () => (await discoverOperatorAgents({ registryDirs: [registryDir] }))[0]!;
    const checkCredential = async () => {
      const source = await discover(), baseUrl = source.baseUrl;
      const instance = controller.running.get(driver.id)?.summary.compactionPreviewInstance;
      if (baseUrl === undefined || typeof instance !== "string") return undefined;
      return await readCompactionPreviewCredential(registryDir, { sourceId, pid: process.pid, startedAt, baseUrl, instance });
    };
    const original = await discover(), proof = (await checkCredential())!;
    expect(proof?.endpoint).toMatch(/^http:\/\/(?:127\.|\[::1\])/u);
    expect(original.processJobsBearer).toBeUndefined();
    const credential = join(compactionPreviewCredentialDirectory(registryDir), `${proof.instance}.json`);
    const info = await (await fetch(`${original.baseUrl}/v1/info`)).json() as { capabilities: Record<string, unknown> };
    expect(info.capabilities.jobs).toBeUndefined();
    expect(info.capabilities.compactionPreview).toEqual({ version: 1, instance: proof.instance });
    expect(JSON.stringify({ discovery: original, info }).includes(proof.bearer)).toBe(false);
    expect(JSON.stringify({ discovery: original, info }).includes(proof.receiptKey)).toBe(false);

    let pausePreview = false;
    let markEntered!: () => void;
    const entered = new Promise<void>(resolve => { markEntered = resolve; });
    web = await startWebServer({ host: "127.0.0.1", port: 0, staticDir, env, stateDir: join(root, "web"), registryDirs: [registryDir],
      discoveryIntervalMs: 0, purgeIntervalMs: 0, fetchImpl: (async (input, init) => {
        const response = await fetch(input, init);
        if (pausePreview && String(input).endsWith("/preview")) {
          await new Promise<void>(resolve => { releasePreview = resolve; markEntered(); });
        }
        return response;
      }) as typeof fetch });
    const base = `http://127.0.0.1:${web.port}/api/v1`;
    const post = (url: string, value: unknown, origin = new URL(base).origin) => fetch(url, {
      method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(value),
    });
    const bootstrap = await (await fetch(`${base}/bootstrap`)).json() as { agents: unknown[] };
    expect(bootstrap.agents).toEqual([expect.objectContaining({ sourceId, supportsCompactionPreview: true })]);
    expect(JSON.stringify(bootstrap).includes(proof.bearer)).toBe(false);
    const created = await (await post(`${base}/threads`, { sourceId })).json() as { thread: { id: string } };
    const thread = `${base}/threads/${created.thread.id}`;
    const detail = async () => await (await fetch(`${thread}?full=1`)).json() as {
      thread: { runState: { id?: string; status: string } }; messages: { id: string; parts: { kind?: string; operationId?: string }[] }[];
    };
    for (const text of ["Synthetic round one", "Synthetic round two", "Synthetic confirmation"]) {
      const admitted = await post(`${thread}/turns`, { text });
      expect(admitted.status).toBe(202);
      const { turn } = await admitted.json() as { turn: { id: string } };
      expect(turn.id).toEqual(expect.any(String));
      // Cold subprocess and SQLite startup under CI load may take longer than
      // a unit-test timeout. Wait for this specific turn, not any idle result.
      let settled: string | undefined;
      await vi.waitFor(async () => {
        const { runState } = (await detail()).thread;
        expect(runState.id).toBe(turn.id);
        expect(runState.status).not.toBe("running");
        settled = runState.status;
      }, { timeout: 15_000, interval: 100 });
      expect(settled).toBe("complete");
    }
    const outcome = await (await post(`${thread}/compact`, {})).json() as { operationId: string };
    expect(outcome).toMatchObject({ status: "succeeded", previewSupported: true });
    const reply = await detail();
    const marker = reply.messages.find(row => row.parts.some(part => part.kind === "compaction" && part.operationId === outcome.operationId));
    expect(marker).toBeDefined();
    expect(JSON.stringify(reply)).not.toContain("private-design.txt");
    const route = `${thread}/compactions/${marker!.id}/preview`;
    expect((await post(route, {}, "https://unrelated.example")).status).toBe(403);
    const preview = await post(route, {});
    expect(preview.status).toBe(200);
    expect(preview.headers.get("cache-control")).toContain("private, no-store");
    expect(preview.headers.get("x-mono-compaction-preview-receipt")).toBeNull();
    const result = await preview.json() as { text: string };
    expect(result).toMatchObject({ redacted: true, tokenCountsExact: false, tokensBefore: expect.any(Number), tokensAfter: expect.any(Number) });
    expect(result.text).toContain("Fictional checkpoint for [host-path]");
    expect(result.text).not.toContain("/Users/fictional/");
    const operatorPreview = `${proof.endpoint}/v1/conversations/${encodeURIComponent(`web:${created.thread.id}`)}/compactions/${outcome.operationId}/preview`;
    expect((await fetch(operatorPreview)).status).toBe(401);
    expect((await fetch(operatorPreview, { headers: { authorization: "Bearer incorrect-fixture" } })).status).toBe(401);
    expect((await fetch(operatorPreview, { headers: { authorization: `Bearer ${proof.bearer}` } })).status).toBe(404);

    pausePreview = true;
    const inFlight = post(route, {});
    await entered;
    await chmod(credential, 0o644);
    expect(await checkCredential()).toBeUndefined();
    releasePreview?.();
    expect((await inFlight).status).toBe(404);
    expect((await post(route, {})).status).toBe(404); // Stale Web connection cannot use its former credential.
    await stopChannel(controller, driver.id, "synthetic-rotation");
    expect(await readdir(compactionPreviewCredentialDirectory(registryDir))).toEqual([]);
    expect((await startChannel(controller, driver, "synthetic-rotation")).kind).toBe("running");
    await publish();
    const replacement = (await checkCredential())!;
    expect(replacement?.instance).not.toBe(proof.instance);
    expect(replacement?.bearer === proof.bearer).toBe(false);
    expect(await proof.isCurrent()).toBe(false);
    const oldRequest = await fetch(operatorPreview.replace(proof.endpoint, replacement.endpoint), { headers: { authorization: `Bearer ${proof.bearer}` } });
    expect(oldRequest.status).toBe(401);

    await stopChannel(controller, driver.id, "synthetic-opt-out");
    const optOut = { ...config, runtime: { ...config.runtime, session: { ...config.runtime.session, continuity: { enabled: false } } } };
    await writeFile(configPath, JSON.stringify(optOut));
    expect((await startChannel(controller, driver, "synthetic-opt-out")).kind).toBe("running");
    await publish();
    const optedOut = await discover();
    expect(await checkCredential()).toBeUndefined();
    const optedOutInfo = await (await fetch(`${optedOut.baseUrl}/v1/info`)).json() as { capabilities: Record<string, unknown> };
    expect(optedOutInfo.capabilities.compactionPreview).toBeUndefined();
    expect(optedOutInfo.capabilities.manualCompaction).toEqual({ version: 1, progress: 1 });

    await stopChannel(controller, driver.id, "synthetic-unsafe-directory");
    await writeFile(configPath, JSON.stringify(config));
    await chmod(compactionPreviewCredentialDirectory(registryDir), 0o755);
    expect((await startChannel(controller, driver, "synthetic-unsafe-directory")).kind).toBe("running");
    await publish();
    const unsafe = await discover();
    expect(await checkCredential()).toBeUndefined();
    expect(await readdir(compactionPreviewCredentialDirectory(registryDir))).toEqual([]);
    const skipped = await post(`${unsafe.baseUrl}/v1/conversations/web%3Auntouched/compact`, {});
    expect(skipped.status).toBe(200);
    expect(await skipped.json()).toMatchObject({ status: "skipped", reason: "nothing_to_compact" });
  } finally {
    releasePreview?.();
    await web?.stop();
    await stopChannel(controller, driver.id, "synthetic-stop");
    await trace.stop();
    await runtime.disposeAllSessions?.();
    await rm(root, { recursive: true, force: true });
  }
}, 65_000);
