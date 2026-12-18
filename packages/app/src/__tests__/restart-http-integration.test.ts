import { describe, expect, it, vi } from "vitest";
import { SETTINGS_V2_SUBAGENTS_HEADER, SETTINGS_V2_SUBAGENTS_HEADER_VALUE, startTuiAdapter } from "@mono-agent/channel-operator";
import { createSupervisedRestartAuthority } from "../service/restart/supervised-restart-authority.js";
import { createSupervisedRestartLatch, AGENT_RESTART_EXIT_CODE } from "../service/restart/supervised-restart-latch.js";
import { systemdUnitName } from "../service/systemd/systemd.js";

import { request as httpRequest } from "node:http";
import { chmod, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseAgentSettingsSaveAndRestartResult, type AgentSettingsPreview, type AgentSettingsSaveAndRestartInput,
  type AgentSettingsSaveAndRestartContext,
} from "@mono-agent/channel-operator";
import { withSettingsJsonLock } from "@mono-agent/contracts";
import { resolveJsonMonoAgentConfig } from "@mono-agent/config";
import { createAgentSettingsService } from "../setup/agent-settings.js";
import { managedSettingsDigest } from "../setup/managed-settings-restart.js";
import {
  assertBackgroundInputVersionsUnchanged, captureDurableBackgroundInputs, encodeBackgroundSnapshot, sameBackgroundSnapshot,
} from "../service/background/background-snapshot.js";
import { resolveApprovedBackgroundSnapshot, stageApprovedBackgroundSnapshot } from "../service/background/approved-background-snapshot.js";
import { acquireFilesystemLifecycleLock } from "../service/launchd/launchd-lifecycle-lock.js";
import { deriveLaunchdLabel, launchdPathsFor } from "../service/launchd/launchd.js";
import { assertManagedSettingsLifecycle, retainManagedSettingsLifecycle, withManagedSettingsLifecycle } from "../service/launchd/managed-settings-lifecycle.js";
import { resolveInstanceTarget } from "../service/background/target.js";
import { defaultBackgroundDeps } from "../service/background/deps.js";
import { restartBackground } from "../service/background/background.js";
import { withLaunchdMaintenanceControllerLock } from "../service/launchd/launchd-maintenance-gate.js";
import { managedSettingsOperationWriter, readManagedSettingsOperation, type ManagedSettingsBinding } from "../service/launchd/managed-settings-operation.js";

const CONFIG = "/work/demo/mono-agent.config.json";

describe("actual host acceptance across operator HTTP", () => {
  it("answers /v1/info promptly and refuses restart when the real authority's fake supervisor never answers", async () => {
    const latch = createSupervisedRestartLatch();
    const authority = createSupervisedRestartAuthority({ configPath: CONFIG, startedAt: "boot-1", platform: "linux",
      pid: 777, systemdRun: () => new Promise(() => undefined) }, latch);
    const adapter = await startTuiAdapter({ apiKey: "owner", responder: { respond: async () => ({ text: "unused" }) }, restart: authority });
    try {
      const at = Date.now();
      const info = await fetch(adapter.infoUrl, { headers: { authorization: "Bearer owner" } });
      expect(info.status).toBe(200);
      expect((await info.json() as { capabilities: { restart: { supported: boolean } } }).capabilities.restart.supported).toBe(false);
      expect(Date.now() - at).toBeLessThan(500);
      const response = await fetch(`${adapter.baseUrl}/v1/restart`, {
        method: "POST", headers: { authorization: "Bearer owner", "content-type": "application/json" }, body: "{}",
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { message: "Supervisor verification timed out." } });
      expect(latch.exitCode).toBe(0);
    } finally { await adapter.stop(); }
  });
  it("accepts a slow startup-input check through the operator POST", async () => {
    const latch = createSupervisedRestartLatch();
    const stop = vi.fn();
    latch.onStop(stop);
    let preparationStarted!: () => void;
    const preparation = new Promise<void>((resolve) => { preparationStarted = resolve; });
    const authority = createSupervisedRestartAuthority({ configPath: CONFIG, startedAt: "boot-1", platform: "linux",
      pid: 777, systemdRun: async () => ({ code: 0, stderr: "", stdout: [
        "LoadState=loaded", "ActiveState=active", "MainPID=777",
        `FragmentPath=/home/u/.config/systemd/user/${systemdUnitName(CONFIG)}`,
        `ExecStart=argv[]=/node /cli start --foreground --config ${CONFIG} --expected-background-snapshot proof`,
        "Restart=on-failure",
      ].join("\n") }),
      verifyStartupInputs: () => new Promise((resolve) => {
        setTimeout(() => resolve({ supported: true }), 7_000);
        preparationStarted();
      }),
    }, latch);
    const adapter = await startTuiAdapter({ apiKey: "owner", responder: { respond: async () => ({ text: "unused" }) }, restart: authority });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const request = fetch(`${adapter.baseUrl}/v1/restart`, {
        method: "POST", headers: { authorization: "Bearer owner", "content-type": "application/json" }, body: "{}",
      });
      await preparation;
      await vi.advanceTimersByTimeAsync(7_000);
      const response = await request;
      expect(response.status).toBe(202);
      await expect(response.json()).resolves.toMatchObject({ process: { pid: 777 } });
      expect(latch.exitCode).toBe(AGENT_RESTART_EXIT_CODE);
      expect(stop).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); await adapter.stop(); }
  });
  it("gives concurrent callers one committed operation, one 202, one 409 and one stop", async () => {
    const latch = createSupervisedRestartLatch();
    const stop = vi.fn();
    latch.onStop(stop);
    const run = vi.fn(async () => ({ code: 0, stderr: "", stdout: [
      "LoadState=loaded", "ActiveState=active", "MainPID=777",
      `FragmentPath=/home/u/.config/systemd/user/${systemdUnitName(CONFIG)}`,
      `ExecStart=argv[]=/node /cli start --foreground --config ${CONFIG} --expected-background-snapshot proof`,
      "Restart=on-failure", "RestartPreventExitStatus=", "SuccessExitStatus=",
    ].join("\n") }));
    const authority = createSupervisedRestartAuthority({ configPath: CONFIG, startedAt: "boot-1", platform: "linux",
      pid: 777, systemdRun: run }, latch);
    const adapter = await startTuiAdapter({ apiKey: "owner", responder: { respond: async () => ({ text: "unused" }) }, restart: authority });
    try {
      const request = () => fetch(`${adapter.baseUrl}/v1/restart`, {
        method: "POST", headers: { authorization: "Bearer owner", "content-type": "application/json" }, body: "{}",
      });
      const responses = await Promise.all([request(), request()]);
      expect(responses.map((response) => response.status).sort()).toEqual([202, 409]);
      const bodies = await Promise.all(responses.map(async (response) => await response.json())) as Array<{
        operation: { id: string };
      }>;
      expect(bodies[0]!.operation.id).toBe(bodies[1]!.operation.id);
      expect(latch.exitCode).toBe(AGENT_RESTART_EXIT_CODE);
      expect(stop).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenCalled();
    } finally { await adapter.stop(); }
  });
});

async function compoundFixture(options: {
  dark?: boolean;
  verify?: () => void | Promise<void>;
  beforePublish?: () => void;
  afterSave?: () => void;
  duringPrep?: () => void | Promise<void>;
  afterPrep?: () => void | Promise<void>;
} = {}) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "settings-restart-http-")));
  const configPath = join(cwd, "mono-agent.config.json");
  const original = JSON.stringify({ agent: { name: "Harbor" }, runtime: { model: "openai-codex:gpt-6.1-terra" }, context: { identityPath: "IDENTITY.md" } });
  await writeFile(configPath, original);
  await writeFile(join(cwd, "IDENTITY.md"), "# Identity\nA fictional example.\n");
  const env = { PATH: "/usr/bin:/bin" };
  const proofKey = Buffer.alloc(32, 8);
  const capture = () => captureDurableBackgroundInputs({ cwd, configPath, operationalEnvironment: env, proofKey });
  const loaded = await capture();
  const encoded = encodeBackgroundSnapshot(loaded.snapshot);
  const label = deriveLaunchdLabel(configPath);
  const target = { label, paths: launchdPathsFor(label, cwd) };
  const managedRoot = join(cwd, ".mono-agent");
  const operationPath = join(managedRoot, "managed-settings-operations", `${label}.json`);
  const approval = { configPath, label, managedRoot, encodedSnapshot: encoded, launchProof: "runtime-proof" };
  const processIdentity = { pid: process.pid, startedAt: new Date(performance.timeOrigin).toISOString() };
  const opId = "fictional-settings-operation";
  const sourceId = "fixture-source";
  const stop = vi.fn();
  const latch = createSupervisedRestartLatch(); latch.onStop(stop);
  let release: (() => Promise<void>) | undefined;
  const launchctlPrint = [
    "\tprogram = /usr/bin/env", "\targuments = {",
    ...["/usr/bin/env", "-i", "MONO_AGENT_MANAGED_WORKER=1", `PATH=${env.PATH}`, "/node", "/cli.js", "start", "--foreground", "--config", configPath,
      "--expected-background-snapshot", encoded, "--expected-managed-runtime-launch", "runtime-proof"].map((arg) => `\t\t${arg}`),
    "\t}", "\tsemaphores = {", "\t\tsuccessful exit => 0", "\t}", `\tworking directory = ${cwd}`,
    `\tpath = ${target.paths.plistPath}`, `\tstdout path = ${target.paths.stdoutPath}`, `\tstderr path = ${target.paths.stderrPath}`, `\tpid = ${process.pid}`,
  ].join("\n");
  const readOperation = () => readManagedSettingsOperation(target);
  const publish = vi.fn(options.beforePublish);
  const restartPrepare = vi.fn(async (held: object) => {
    assertManagedSettingsLifecycle(held, target);
    expect(await acquireFilesystemLifecycleLock(target)).toBeUndefined();
    expect(await readOperation()).toMatchObject({ phase: "saved" });
    await options.duringPrep?.();
    const inputs = await capture();
    const staged = await stageApprovedBackgroundSnapshot(approval, inputs.snapshot);
    try { await options.afterPrep?.(); } catch (error) { await staged.dispose(); throw error; }
    return { supported: true, configFingerprint: inputs.snapshot.configFingerprint, dispose: staged.dispose,
      publish: () => { publish(); assertBackgroundInputVersionsUnchanged(inputs.inputVersions); staged.publish(); release = retainManagedSettingsLifecycle(held, target); } };
  });
  const authority = createSupervisedRestartAuthority({ configPath, ...processIdentity, platform: "darwin",
    getuid: () => 501,
    launchdRunner: async () => ({ code: 0, stdout: launchctlPrint, stderr: "" }),
    prepareHeldStartupInputs: restartPrepare,
    prepareStartupInputs: async () => {
      const unlock = await acquireFilesystemLifecycleLock(target);
      if (unlock === undefined) return { supported: false, dispose: async () => undefined };
      return { supported: true, publish: vi.fn(), dispose: unlock };
    },
  }, latch);
  const assertFirstPublish = vi.fn();
  const verifyBinding = vi.fn(async (binding: ManagedSettingsBinding) => {
    if (binding.definitionDigest !== "1".repeat(64) || binding.runtimeDigest !== "2".repeat(64) || binding.helperDigest !== "3".repeat(64)
      || binding.loadedSnapshot !== encoded) throw new Error("fixture definition or runtime changed");
    const current = await capture();
    if (!sameBackgroundSnapshot(current.snapshot, loaded.snapshot)) throw new Error("fixture loaded inputs changed");
    await options.verify?.();
    return () => { assertFirstPublish(); assertBackgroundInputVersionsUnchanged(current.inputVersions); };
  });
  const log = vi.fn(options.afterSave);
  const service = createAgentSettingsService({ cwd, configPath, env, loaded: resolveJsonMonoAgentConfig({ cwd, json: JSON.parse(original) }),
    catalog: { lookup: () => undefined, isEmbeddingOnly: () => false, listProviders: () => [] },
    provenance: async () => "fixture", routeInputsKnown: true, log,
    ...(options.dark ? {} : { managedRestart: { sourceId, worker: { target, authority, loadProofKey: async () => proofKey, verifyBinding } } }),
  });
  const adapter = await startTuiAdapter({ responder: { respond: async () => ({ text: "unused" }) }, restart: authority, agentSettings: service });
  const url = `${adapter.baseUrl}/v1/agent-settings`;
  const post = (body: unknown, path = `${url}/save-and-restart`) => fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const review = async (value = "Grove"): Promise<AgentSettingsPreview> => {
    const { process, revision } = await service.read();
    return service.preview({ version: 1, revision, process, intent: { kind: "edit", edits: [{ kind: "set", field: "agent.name", value }] } });
  };
  const prepare = async (preview: AgentSettingsPreview, changes: Partial<ManagedSettingsBinding> = {}) => {
    if (preview.kind !== "ready") throw new Error("Expected a ready fixture");
    const request = { version: 1, process: preview.process, operationId: opId, receipt: preview.receipt, confirmed: true } as const;
    await withManagedSettingsLifecycle(target, (held) => managedSettingsOperationWriter.prepare(held, { operationId: opId, binding: {
      sourceId, configPath, cwd, definitionDigest: "1".repeat(64), runtimeDigest: "2".repeat(64), helperDigest: "3".repeat(64),
      workerVersion: 1, helperVersion: 1, loadedSnapshot: encoded,
      process: preview.process, expiresAt: preview.expiresAt, revision: preview.revision, receiptDigest: managedSettingsDigest(preview.receipt), ...changes,
    } }));
    return request;
  };
  const files = { configPath, backup: `${configPath}.bak`, operationPath };
  return { adapter, cwd, files, url, target, original, loaded, authority, latch, stop, publish, restartPrepare, readOperation, approval, log,
    service, post, review, prepare, assertFirstPublish, verifyBinding,
    cleanup: async () => { await adapter.stop(); await release?.(); await rm(cwd, { force: true, recursive: true }); } };
}

it("advertises settings groups independently of the managed restart port and no-op cannot obtain a receipt", async () => {
  for (const dark of [true, false]) {
    const f = await compoundFixture({ dark });
    try {
      await writeFile(f.files.backup, "previous backup must not change", { mode: 0o600 });
      const configBefore = await stat(f.files.configPath);
      const backupBefore = await stat(f.files.backup);
      const noOp = await f.review("Harbor");
      expect(noOp.kind).toBe("no-op"); expect(noOp).not.toHaveProperty("receipt");
      const info = await (await fetch(f.adapter.infoUrl)).json() as { capabilities: Record<string, unknown> };
      expect(Object.keys(info.capabilities).filter((key) => key.startsWith("agentSettings")).sort()).toEqual(["agentSettings", "agentSettingsV2"]);
      expect(info.capabilities.agentSettings).toEqual({ version: 1, preview: true, save: true, undo: true });
      expect(info.capabilities.agentSettingsV2).toEqual({ version: 2, groups: ["delegation", "tools", "sandbox", "web", "providers", "telegram", "slack", "webhook", "openai-api", "cron", "webhook-endpoints", "trigger-folders", "helpers"] });
      const negotiation = await fetch(`${f.url}/save-and-restart`);
      expect(negotiation.status).toBe(dark ? 404 : 200);
      expect(negotiation.headers.get("cache-control")).toContain("no-store");
      if (!dark) expect(await negotiation.json()).toEqual({ version: 1, saveAndRestart: true });
      const expandedNegotiation = await fetch(`${f.adapter.baseUrl}/v2/agent-settings/save-and-restart`);
      expect(expandedNegotiation.status).toBe(dark ? 501 : 200);
      if (!dark) expect(await expandedNegotiation.json()).toEqual({ version: 2, saveAndRestart: true });
      const r = await f.post({ version: 1, process: noOp.process, operationId: "fixture", receipt: "a".repeat(64), confirmed: true });
      expect(r.status).toBe(dark ? 404 : 409);
      expect(await f.readOperation()).toBeUndefined();
      expect(await readFile(f.files.configPath, "utf8")).toBe(f.original);
      expect(await readFile(f.files.backup, "utf8")).toBe("previous backup must not change");
      expect((await stat(f.files.configPath)).ino).toBe(configBefore.ino);
      expect((await stat(f.files.backup)).ino).toBe(backupBefore.ino);
      expect(f.publish).not.toHaveBeenCalled(); expect(f.stop).not.toHaveBeenCalled();
    } finally { await f.cleanup(); }
  }
});

it.each(["swapped receipt", "stale revision", "wrong ID", "wrong source", "wrong process", "wrong definition", "wrong runtime", "wrong helper", "expired binding", "pending file edit"])(
  "refuses %s before the guarded write and without exposing private state", async (kind) => {
    const f = await compoundFixture();
    try {
      const review = await f.review();
      const other = await f.review("Rowan");
      const request = await f.prepare(review, kind === "stale revision" ? { revision: "a".repeat(64) }
        : kind === "wrong source" ? { sourceId: "different-source" }
        : kind === "wrong definition" ? { definitionDigest: "a".repeat(64) }
        : kind === "wrong runtime" ? { runtimeDigest: "a".repeat(64) }
        : kind === "wrong helper" ? { helperDigest: "a".repeat(64) }
        : kind === "expired binding" ? { expiresAt: "2000-01-01T00:00:00.000Z" } : {});
      const body = kind === "swapped receipt" && other.kind === "ready" ? { ...request, receipt: other.receipt }
        : kind === "wrong ID" ? { ...request, operationId: "different-op" }
        : kind === "wrong process" ? { ...request, process: { ...request.process, startedAt: "2000-01-01T00:00:00.000Z" } } : request;
      const original = kind === "pending file edit" ? `${f.original}\n` : f.original;
      if (original !== f.original) await writeFile(f.files.configPath, original);
      const response = await f.post(body);
      expect(response.status).toBe(409);
      expect(await response.text()).not.toContain(f.files.configPath);
      expect(await readFile(f.files.configPath, "utf8")).toBe(original);
      expect(await f.readOperation()).toMatchObject({ phase: "prepared" });
      expect(f.log).not.toHaveBeenCalled(); expect(f.publish).not.toHaveBeenCalled(); expect(f.stop).not.toHaveBeenCalled();
    } finally { await f.cleanup(); }
  });

it("rejects an Undo receipt, rejects compound fields on B1a /save and leaves bare /restart unchanged", async () => {
  const f = await compoundFixture();
  try {
    const edit = await f.review();
    if (edit.kind !== "ready") throw new Error("Expected fixture edit");
    const request = { version: 1, process: edit.process, receipt: edit.receipt, confirmed: true } as const;
    const legacy = `${f.url}/save`;
    expect((await f.post({ ...request, operationId: "fixture" }, legacy)).status).toBe(400);
    expect((await f.post({ ...request, operationId: "fixture" }, `${f.adapter.baseUrl}/v1/restart`)).status).toBe(400);
    expect(await (await f.post(request, legacy)).json()).toMatchObject({ kind: "saved", apply: "next-start" });
    const snapshot = await f.service.read();
    const undo = await f.service.preview({ version: 1, process: snapshot.process, revision: snapshot.revision, intent: { kind: "undo" } });
    expect((await f.post(await f.prepare(undo))).status).toBe(409);
    expect(f.log).toHaveBeenCalledOnce(); expect(f.stop).not.toHaveBeenCalled();
  } finally { await f.cleanup(); }
});

it("fails closed on an unknown private schema, leaving it untouched", async () => {
  const f = await compoundFixture();
  try {
    const body = await f.prepare(await f.review());
    const invalid = JSON.stringify({ ...await f.readOperation(), schema: "managed-settings-operation.v2" });
    await writeFile(f.files.operationPath, invalid);
    await expect(f.readOperation()).rejects.toThrow("operation state is unavailable");
    const response = await f.post(body);
    expect(response.status).toBe(503);
    expect(await readFile(f.files.operationPath, "utf8")).toBe(invalid);
    expect(await readFile(f.files.configPath, "utf8")).toBe(f.original);
    expect(f.restartPrepare).not.toHaveBeenCalled(); expect(f.stop).not.toHaveBeenCalled();
  } finally { await f.cleanup(); }
});

it.each(["preparation", "approval", "changed backup", "unknown acceptance"])("keeps Save committed after %s, and never resubmits", async (kind) => {
  const f = await compoundFixture({
    duringPrep: () => { if (kind === "preparation") throw new Error("fixture refused"); },
    beforePublish: () => { if (kind === "approval") throw new Error("fixture approval refused"); },
    afterPrep: async () => { if (kind === "changed backup") await writeFile(f.files.backup, "substituted backup"); },
  });
  if (kind === "unknown acceptance") {
    const prepare = f.authority.prepareHeld!.bind(f.authority);
    f.authority.prepareHeld = async (held, signal) => {
      const prepared = (await prepare(held, signal))!;
      return { ...prepared, accept: () => { throw new Error("fixture acknowledgement lost at dispatch"); } };
    };
  }
  try {
    const request = await f.prepare(await f.review());
    const result = parseAgentSettingsSaveAndRestartResult(await (await f.post(request)).json());
    expect(result).toEqual({ version: 1, process: request.process, operationId: request.operationId, save: { kind: "committed", changeCount: 1, savedAt: expect.any(String) },
      restart: kind === "unknown acceptance" ? "unknown" : "refused" });
    expect(await f.readOperation()).toMatchObject({ phase: kind === "approval" ? "restart_refused" : kind === "unknown acceptance" ? "dispatch_started" : "restart_preparation_refused" });
    expect((await f.post(request)).status).toBe(409);
    expect(f.log).toHaveBeenCalledOnce(); expect(f.stop).not.toHaveBeenCalled();
    expect(resolveApprovedBackgroundSnapshot(f.approval)).toEqual(f.loaded.snapshot);
  } finally { await f.cleanup(); }
});

it.each(["CLI", "/v1/restart", "maintenance"])("admits only one stop against a competing %s lifecycle entry", async (competitor) => {
  let enter!: () => void;
  let finish!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const resume = new Promise<void>((resolve) => { finish = resolve; });
  const f = await compoundFixture({ duringPrep: async () => { enter(); await resume; } });
  let pending: Promise<Response> | undefined;
  try {
    const request = await f.prepare(await f.review());
    pending = f.post(request);
    await entered;
    if (competitor === "/v1/restart") {
      expect((await f.post({}, `${f.adapter.baseUrl}/v1/restart`)).status).toBe(409);
    } else if (competitor === "CLI") {
      const target = await resolveInstanceTarget({ cwd: f.cwd, args: { configPath: f.files.configPath }, env: {}, cliPath: "/fixture/dist/cli.js" });
      const runner = vi.fn(async () => { throw new Error("A competing CLI must not enter the supervisor"); });
      expect(await restartBackground({ ...target, paths: f.target.paths }, { ...defaultBackgroundDeps(), runner, stderr: vi.fn() })).toBe(1);
      expect(runner).not.toHaveBeenCalled();
    } else {
      const run = vi.fn(async () => 0);
      expect(await withLaunchdMaintenanceControllerLock(f.target, { getuid: () => 501, currentPid: () => process.pid,
        runner: async () => ({ code: 0, stdout: `\tpid = ${process.pid}\n`, stderr: "" }),
        isAlive: () => true, acquireLifecycleLock: acquireFilesystemLifecycleLock, stderr: vi.fn(),
      }, run)).toBe(0);
      expect(run).not.toHaveBeenCalled();
    }
    finish();
    expect(parseAgentSettingsSaveAndRestartResult(await (await pending).json()).restart).toBe("accepted");
    const record = await f.readOperation();
    expect(record?.phase).toBe("restart_accepted");
    if (record?.phase !== "restart_accepted") throw new Error("Missing accepted record");
    expect(record.save.expectedConfigFingerprint).toBe(resolveApprovedBackgroundSnapshot(f.approval).configFingerprint);
    expect(record.save.configDigest).toBe(managedSettingsDigest(await readFile(f.files.configPath)));
    expect(record.save.backupDigest).toBe(managedSettingsDigest(await readFile(f.files.backup)));
    expect(Date.parse(record.dispatch.waitingUntil) - Date.parse(record.dispatch.startedAt)).toBe(120_000);
    expect(await acquireFilesystemLifecycleLock(f.target)).toBeUndefined();
    expect(f.log).toHaveBeenCalledOnce(); expect(f.publish).toHaveBeenCalledOnce(); expect(f.stop).toHaveBeenCalledOnce();
  } finally { finish(); await pending?.catch(() => undefined); await f.cleanup(); }
});

it("retains one accepted restart and stops via fallback when the HTTP response is lost", async () => {
  let drop: (() => void) | undefined;
  const f = await compoundFixture({ beforePublish: () => drop?.() });
  try {
    const operation = await f.prepare(await f.review());
    await new Promise<void>((resolve, reject) => {
      const request = httpRequest(`${f.url}/save-and-restart`, { method: "POST", headers: { "content-type": "application/json" } }, () => reject(new Error("Expected a lost response")));
      drop = () => request.destroy();
      request.once("error", (error) => { if ((error as NodeJS.ErrnoException).code === "ECONNRESET") resolve(); else reject(error); });
      request.end(JSON.stringify(operation));
    });
    await vi.waitFor(() => expect(f.stop).toHaveBeenCalledOnce(), { timeout: 2_500 });
    expect(await f.readOperation()).toMatchObject({ phase: "restart_accepted", operationId: operation.operationId });
    expect((await f.post(operation)).status).toBe(409);
    expect(f.log).toHaveBeenCalledOnce(); expect(f.publish).toHaveBeenCalledOnce();
  } finally { await f.cleanup(); }
});

it.each(["before commit", "after commit", "preparation", "publication"])("enforces the 25 + 8.5 + 1.5 s budget (%s)", async (phase) => {
  // Deterministic monotonic expiry even when timer callbacks cannot run yet.
  const clock = vi.spyOn(performance, "now");
  let time = 0;
  clock.mockImplementation(() => time);
  let blockPublication: Promise<void> | undefined;
  let request: AgentSettingsSaveAndRestartInput;
  const context: AgentSettingsSaveAndRestartContext = { signal: new AbortController().signal, onAccepted: vi.fn() };
  const f = await compoundFixture({
    verify: () => { if (phase === "before commit") time = 24_999; },
    afterSave: () => { time = phase === "after commit" ? 25_001 : 24_999; },
    duringPrep: () => { if (phase === "preparation") time = 33_499; },
    afterPrep: async () => {
      if (phase === "publication") {
        time = 33_498;
        let entered!: () => void;
        let release!: () => void;
        const locked = new Promise<void>((resolve) => { entered = resolve; });
        const block = new Promise<void>((resolve) => { release = resolve; });
        blockPublication = withSettingsJsonLock(f.files.configPath, async () => { entered(); await block; });
        await locked;
        setTimeout(() => { time = 35_000; release(); }, 20);
      }
    },
  });
  try {
    request = await f.prepare(await f.review());
    if (phase === "before commit") {
      f.assertFirstPublish.mockImplementation(() => { time = 25_001; });
      await expect(f.service.saveAndRestart!(request, context)).rejects.toMatchObject({ code: "agent_settings_conflict" });
      expect(await readFile(f.files.configPath, "utf8")).toBe(f.original);
      await expect(readFile(f.files.backup)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await f.readOperation()).toMatchObject({ phase: "save_not_done" });
    } else {
      await expect(f.service.saveAndRestart!(request, context)).resolves.toMatchObject({ save: { kind: "committed" }, restart: "not_requested" });
      expect(await f.readOperation()).toMatchObject({ phase: "saved" });
      if (phase === "publication") expect(time).toBe(35_000);
    }
    expect(f.publish).not.toHaveBeenCalled(); expect(context.onAccepted).not.toHaveBeenCalled();
  } finally { clock.mockRestore(); await blockPublication; await f.cleanup(); }
});


it("does not attest an identical-byte replacement of the committed inode", async () => {
  const f = await compoundFixture();
  const realPrepare = f.authority.prepareHeld!.bind(f.authority);
  f.authority.prepareHeld = async (held, signal) => {
    const path = `${f.files.configPath}.fixture`;
    await writeFile(path, await readFile(f.files.configPath), { mode: 0o600 });
    await rename(path, f.files.configPath);
    // The restarted candidate is byte-identical but its fingerprint differs
    // from the saved one; the worker must not reach acceptance.
    return await realPrepare(held, signal);
  };
  try {
    const request = await f.prepare(await f.review());
    const result = parseAgentSettingsSaveAndRestartResult(await (await f.post(request)).json());
    expect(result).toMatchObject({ save: { kind: "committed" }, restart: "refused" });
    expect(await f.readOperation()).toMatchObject({ phase: "restart_preparation_refused" });
    expect(f.publish).not.toHaveBeenCalled(); expect(f.stop).not.toHaveBeenCalled();
  } finally { await f.cleanup(); }
});


it("reports a blocked compound write the same way as B1a", async () => {
  const f = await compoundFixture();
  try {
    const request = await f.prepare(await f.review());
    const ignore = join(f.cwd, ".gitignore");
    await writeFile(ignore, "# unsafe ignore fixture\n");
    await chmod(ignore, 0o662);
    const response = await f.post(request);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "agent_settings_blocked" } });
    expect(await f.readOperation()).toMatchObject({ phase: "save_not_done" });
  } finally { await f.cleanup(); }
});

it("keeps lifecycle ownership until cancelled preflight cleans up without dispatch", async () => {
  let entered!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const resume = new Promise<void>((resolve) => { release = resolve; });
  const f = await compoundFixture({ duringPrep: async () => { entered(); await resume; } });
  const cancel = new AbortController();
  const onAccepted = vi.fn();
  let pending: ReturnType<NonNullable<typeof f.service.saveAndRestart>> | undefined;
  try {
    pending = f.service.saveAndRestart!(await f.prepare(await f.review()), { signal: cancel.signal, onAccepted });
    await ready;
    cancel.abort();
    expect(await acquireFilesystemLifecycleLock(f.target)).toBeUndefined();
    expect(await f.readOperation()).toMatchObject({ phase: "saved" });
    release();
    await expect(pending).resolves.toMatchObject({ save: { kind: "committed" }, restart: "not_requested" });
    expect(onAccepted).not.toHaveBeenCalled();
    expect(f.publish).not.toHaveBeenCalled();
  } finally { release(); await pending?.catch(() => undefined); await f.cleanup(); }
});

it("defers the authenticated helper on a committed, unexpired hold and fails closed on unknown state", async () => {
  const f = await compoundFixture();
  try {
    const run = vi.fn(async () => 0);
    const callGate = () => withLaunchdMaintenanceControllerLock(f.target, { getuid: () => 501, currentPid: () => process.pid,
      runner: async () => ({ code: 0, stdout: `\tpid = ${process.pid}\n`, stderr: "" }), isAlive: () => true,
      acquireLifecycleLock: acquireFilesystemLifecycleLock, stderr: vi.fn(),
    }, run);
    await f.prepare(await f.review(), { holdUntil: new Date(Date.now() + 86_400_000).toISOString() });
    await expect(callGate()).resolves.toBe(0);
    const record = (await f.readOperation())!;
    await writeFile(f.files.operationPath, JSON.stringify({ ...record, schema: "managed-settings-operation.v2" }));
    await expect(callGate()).resolves.toBe(1);
    expect(run).not.toHaveBeenCalled();
    await writeFile(f.files.operationPath, JSON.stringify({ ...record, binding: { ...record.binding, holdUntil: "2000-01-01T00:00:00.000Z" } }));
    await expect(callGate()).resolves.toBe(0);
    expect(run).toHaveBeenCalledOnce();
  } finally { await f.cleanup(); }
});

it("checks the prepared binding review version even with a valid legacy receipt", async () => {
  const f = await compoundFixture();
  try {
    const review = await f.review();
    const wire = await f.prepare(review, { reviewVersion: 2 });
    const result = await f.post(wire);
    expect(result.status).toBe(409);
    expect(await f.readOperation()).toMatchObject({ phase: "prepared", binding: { reviewVersion: 2 } });
    expect(f.publish).not.toHaveBeenCalled();
    const { operationId: _operationId, ...save } = wire;
    await expect(f.service.save(save)).resolves.toMatchObject({ kind: "saved" });
  } finally { await f.cleanup(); }
});

it("binds a composed v2 receipt to the v2 compound route with the existing publication fence", async () => {
  const f = await compoundFixture();
  try {
    const { process, revision } = await f.service.v2.read("sandbox");
    const review = await f.service.v2.preview({ version: 2, process, revision, intent: { kind: "edit", basic: [{ kind: "set", field: "agent.name", value: "Atlas" }], edits: [{ kind: "set", field: "sandbox.mode", value: "native" }] } });
    if (review.kind !== "ready") throw new Error(`Not ready: ${JSON.stringify(review.issues)}`);
    // Only the envelope version differs from the private v1 preparation fixture.
    const wire = await f.prepare({ version: 1, process, revision, intent: "edit", kind: "ready", changes: review.basicChanges, warnings: [], issues: [], receipt: review.receipt, expiresAt: review.expiresAt }, { reviewVersion: 2 });
    const older = await f.post(wire);
    expect(older.status).toBe(409);
    expect(await f.readOperation()).toMatchObject({ phase: "prepared" });
    const response = await f.post({ ...wire, version: 2 }, `${f.adapter.baseUrl}/v2/agent-settings/save-and-restart`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ version: 2, operationId: wire.operationId, save: { kind: "committed", changeCount: 2 }, restart: "accepted" });
    expect(f.publish).toHaveBeenCalledOnce();
    expect(JSON.parse(await readFile(f.files.configPath, "utf8"))).toMatchObject({ agent: { name: "Atlas" }, sandbox: { mode: "native" } });
  } finally { await f.cleanup(); }
});


it("does not give a sandbox-only operator service other groups’ preview authority", async () => {
  const f = await compoundFixture({ dark: true });
  const preview = vi.fn(f.service.v2.preview);
  const adapter = await startTuiAdapter({ responder: { respond: async () => ({ text: "unused" }) },
    agentSettings: { ...f.service, v2: { ...f.service.v2, groups: ["sandbox"], preview } } });
  try {
    const { process, revision } = await f.service.v2.read("sandbox");
    const previewUrl = `${adapter.baseUrl}/v2/agent-settings/preview`;
    // An unnegotiated subagent intent is refused at decoding, even before group checks.
    const enable = { version: 2, process, revision, intent: { kind: "subagents-enable" } };
    expect((await f.post(enable, previewUrl)).status).toBe(400);
    expect((await fetch(previewUrl, { method: "POST", headers: { "content-type": "application/json", [SETTINGS_V2_SUBAGENTS_HEADER]: SETTINGS_V2_SUBAGENTS_HEADER_VALUE },
      body: JSON.stringify(enable) })).status).toBe(501);
    const tools = { kind: "edit", basic: [], edits: [{ kind: "set", field: "tools.disallowedTools", value: ["Exec"] }] };
    expect((await f.post({ version: 2, process, revision, intent: tools }, previewUrl)).status).toBe(501);
    expect(preview).not.toHaveBeenCalled();
    const supported = await f.post({ version: 2, process, revision, intent: { kind: "edit", basic: [], edits: [{ kind: "set", field: "sandbox.mode", value: "native" }] } }, previewUrl);
    expect(supported.status).toBe(200);
    expect(preview).toHaveBeenCalledOnce();
  } finally { await adapter.stop(); await f.cleanup(); }
});
