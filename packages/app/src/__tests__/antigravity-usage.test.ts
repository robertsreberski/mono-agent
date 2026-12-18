// Antigravity quota from the CLI's own `agy usage --json` report: the strict
// parser, the on-demand cache, the real supervised read against a fake `agy`,
// agent activation and the ProviderUsage tool. Fictional data only.
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ConversationHarnessRuntimeOptionsInput } from "@mono-agent/conversation";
import type { MonoAgentConfig } from "@mono-agent/config";
import { PROVIDER_USAGE_SCHEMA, type ProviderUsage } from "@mono-agent/contracts";
import { parseMonoRuntimeModelReference } from "@mono-agent/turn/host/config";
import { createSandboxPolicy } from "@mono-agent/turn/host/sandbox";
import { afterEach, describe, expect, it, vi } from "vitest";

// Count process creation without changing it: a stop during preparation must create none.
const runner = vi.hoisted(() => ({ started: 0 }));
vi.mock("@mono-agent/turn/tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@mono-agent/turn/tools")>();
  return { ...actual, startPreparedProcess: (...args: Parameters<typeof actual.startPreparedProcess>) => { runner.started += 1; return actual.startPreparedProcess(...args); } };
});

import { ANTIGRAVITY_USAGE_DEADLINE_MS, createAntigravityUsageService, parseAntigravityUsage, type AntigravityUsageTarget } from "../providers/antigravity-usage.js";
import { createProviderUsageService, PROVIDER_USAGE_CACHE_MS } from "../providers/provider-usage.js";
import { createAgentProviderUsage } from "../providers/provider-usage-scope.js";
import { createProviderUsageRuntimeExtension } from "../providers/provider-usage-tool.js";
import { ANTIGRAVITY_USAGE_TIMEOUT_MS, readAntigravityUsage, type AntigravityUsageRead } from "../subagents/antigravity-cli.js";

const fake = new URL("./fixtures/fake-agy-usage.mjs", import.meta.url);
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

/** The observed shape with fictional values: two model groups, one without reset times. */
function usageBody(overrides: { groups?: unknown; status?: string; name?: string } = {}) {
  return {
    conversation_id: "", status: overrides.status ?? "SUCCESS", duration_seconds: 0, num_turns: 0,
    response: "Group\tLimit\tRemaining\nFictional\tWeekly\t12%\n",
    usage: { input_tokens: 0, output_tokens: 0 },
    command: { name: overrides.name ?? "usage", data: { description: "Fictional quota description.", groups: overrides.groups ?? [
      { name: "Gemini Models", description: "Fictional.", buckets: [
        { id: "gemini-weekly", name: "Weekly Limit Remaining", description: "Fictional.", window: "weekly", remaining_fraction: 0.88, reset_time: "2030-01-08T00:00:00Z" },
        { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.4, reset_time: "2030-01-05T02:00:00Z" },
      ] },
      { name: "Claude and GPT models", buckets: [
        { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1 },
        { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.755 },
      ] },
    ] } },
  };
}
const json = (value: unknown) => JSON.stringify(value);
const failureOf = (stdout: string) => { try { parseAntigravityUsage(stdout); } catch (error) { return (error as { code?: string }).code; } return "ok"; };
const gemini = (buckets: unknown[]) => [{ name: "Gemini Models", buckets }];

describe("agy usage parser", () => {
  it("maps known group windows to used percentages and keeps only reported resets", () => {
    expect(parseAntigravityUsage(json(usageBody()))).toEqual([
      { kind: "gemini-5h", label: "Gemini · 5h", usedPercent: 60, periodMs: 18_000_000, resetsAt: "2030-01-05T02:00:00.000Z" },
      { kind: "gemini-weekly", label: "Gemini · Weekly", usedPercent: 12, periodMs: 604_800_000, resetsAt: "2030-01-08T00:00:00.000Z" },
      { kind: "claude-gpt-5h", label: "Claude & GPT · 5h", usedPercent: 25, periodMs: 18_000_000 },
      { kind: "claude-gpt-weekly", label: "Claude & GPT · Weekly", usedPercent: 0, periodMs: 604_800_000 },
    ]);
  });

  it("skips unknown windows and groups, out-of-range fractions and malformed resets without inventing a value", () => {
    const windows = parseAntigravityUsage(json(usageBody({ groups: [
      { name: "Fictional Other Models", buckets: [{ window: "weekly", remaining_fraction: 0.5 }] },
      { name: "Gemini Models", buckets: [
        { window: "monthly", remaining_fraction: 0.5 }, { window: "weekly", remaining_fraction: 1.2 },
        { window: "weekly", remaining_fraction: -0.1 }, { window: "weekly", remaining_fraction: "0.5" }, { window: "weekly" },
        { window: "5h", remaining_fraction: 0.5, reset_time: "soon" }, { window: "weekly", remaining_fraction: 0.25 },
      ] },
    ] })));
    expect(windows).toEqual([{ kind: "gemini-weekly", label: "Gemini · Weekly", usedPercent: 75, periodMs: 604_800_000 }]);
  });

  it("accepts only explicitly zoned resets on real calendar days", () => {
    const resets = (reset_time: unknown) => parseAntigravityUsage(json(usageBody({ groups: gemini([
      { window: "5h", remaining_fraction: 0.5 }, { window: "weekly", remaining_fraction: 0.5, reset_time },
    ]) }))).map((window) => [window.kind, window.resetsAt]);
    expect(resets("2030-01-08T02:00:00.123456789+02:00")).toEqual([["gemini-5h", undefined], ["gemini-weekly", "2030-01-08T00:00:00.123Z"]]);
    for (const invalid of ["2030-02-30T00:00:00Z", "2030-01-08T00:00:00", "2030-01-08", "2030-13-01T00:00:00Z", "2030-01-08T24:30:00Z", 1893456000]) {
      expect(resets(invalid), String(invalid)).toEqual([["gemini-5h", undefined]]);
    }
  });

  it.each([
    ["non-JSON", "Weekly Limit Remaining 95%", "invalid_response"],
    ["a JSON array", "[]", "invalid_response"],
    ["a failed CLI status", json(usageBody({ status: "ERROR" })), "unavailable"],
    ["another command", json(usageBody({ name: "models" })), "invalid_response"],
    ["text-only response", json({ ...usageBody(), command: { name: "usage", data: {} } }), "invalid_response"],
    ["only invalid buckets", json(usageBody({ groups: gemini([{ window: "weekly", remaining_fraction: 2 }]) })), "invalid_response"],
    ["an ambiguous repeated window", json(usageBody({ groups: gemini([{ window: "5h", remaining_fraction: 0.5 }, { window: "5h", remaining_fraction: 0.9 }]) })), "invalid_response"],
    ["an unbounded group list", json(usageBody({ groups: Array(33).fill({ name: "x", buckets: [] }) })), "invalid_response"],
  ])("rejects %s", (_name, stdout, code) => {
    expect(failureOf(stdout)).toBe(code);
  });
});

function target(): AntigravityUsageTarget {
  return { config: { subagents: { enabled: true, antigravity: { command: "/synthetic/agy" } } } as unknown as MonoAgentConfig,
    env: { HOME: "/synthetic/home" }, sandbox: () => ({ blocked: false }) };
}
function service(reads: AntigravityUsageRead[], start = Date.parse("2030-01-05T00:00:00Z")) {
  let clock = start;
  let identity = "1:1:10:1";
  const read = vi.fn(async () => reads.length > 1 ? reads.shift()! : reads[0]!);
  const usage = createAntigravityUsageService({ read, now: () => clock,
    resolve: async (path) => ({ path: path ?? "/synthetic/agy", identity }) });
  return { usage, read, advance: (ms: number) => { clock += ms; }, replace: (next: string) => { identity = next; } };
}
const ok = (body: unknown = usageBody()): AntigravityUsageRead => ({ status: "ok", stdout: json(body) });
const noZeroOnError = (value: ProviderUsage | undefined) => {
  expect(value?.error).toBeDefined();
  expect(value?.windows.some((window) => window.usedPercent === 0 && !value.stale)).toBe(false);
};

describe("Antigravity usage cache", () => {
  it("reads on demand, serves five minutes from cache and lets a manual refresh re-read a success", async () => {
    const f = service([ok()]);
    const first = await f.usage.snapshot(target());
    expect(first).toMatchObject({ providerId: "antigravity", label: "Antigravity", stale: false, fetchedAt: "2030-01-05T00:00:00.000Z" });
    expect(first?.windows).toHaveLength(4);
    expect(first?.error).toBeUndefined();
    await f.usage.snapshot(target());
    expect(f.read).toHaveBeenCalledTimes(1);
    await f.usage.refresh(target());
    expect(f.read).toHaveBeenCalledTimes(2);
    f.advance(PROVIDER_USAGE_CACHE_MS);
    expect((await f.usage.snapshot(target()))?.stale).toBe(true); // last good while a shared read revalidates
    expect(f.read).toHaveBeenCalledTimes(3);
  });

  it.each([
    [{ status: "unavailable", reason: "failed" }, "unavailable"], [{ status: "unavailable", reason: "not-found" }, "unavailable"],
    [{ status: "unavailable", reason: "sandbox" }, "unavailable"], [{ status: "unavailable", reason: "timeout" }, "timeout"],
    [{ status: "unavailable", reason: "oversized" }, "invalid_response"], [{ status: "ok", stdout: "not json" }, "invalid_response"],
    [{ status: "ok", stdout: json(usageBody({ status: "ERROR" })) }, "unavailable"],
  ] as const)("reports %j as %s with no windows, and refresh honours the backoff", async (read, code) => {
    const f = service([read]);
    const value = await f.usage.snapshot(target());
    expect(value).toMatchObject({ providerId: "antigravity", windows: [], stale: false, error: { code } });
    noZeroOnError(value);
    await f.usage.refresh(target());
    expect(f.read).toHaveBeenCalledTimes(1);
    f.advance(PROVIDER_USAGE_CACHE_MS);
    await f.usage.refresh(target());
    expect(f.read).toHaveBeenCalledTimes(2);
  });

  it("keeps last-good windows only as stale evidence after a failure", async () => {
    const f = service([ok(), { status: "unavailable", reason: "timeout" }]);
    await f.usage.snapshot(target());
    f.advance(PROVIDER_USAGE_CACHE_MS);
    const failed = await f.usage.refresh(target());
    expect(failed).toMatchObject({ stale: true, fetchedAt: "2030-01-05T00:00:00.000Z", error: { code: "timeout" } });
    expect(failed?.windows).toHaveLength(4);
  });

  it("drops cached quota and reads again when the agy executable is replaced", async () => {
    const f = service([ok(), ok(usageBody({ groups: gemini([{ window: "weekly", remaining_fraction: 0.5 }]) }))]);
    expect((await f.usage.snapshot(target()))?.windows).toHaveLength(4);
    f.replace("1:2:12:2");
    const next = await f.usage.snapshot(target());
    expect(f.read).toHaveBeenCalledTimes(2);
    expect(next?.windows.map((window) => [window.kind, window.usedPercent])).toEqual([["gemini-weekly", 50]]);
    expect(next?.stale).toBe(false);
  });

  it("shares one CLI run between concurrent readers and returns nothing after stop", async () => {
    const f = service([ok()]);
    await Promise.all([f.usage.snapshot(target()), f.usage.refresh(target()), f.usage.snapshot(target())]);
    expect(f.read).toHaveBeenCalledTimes(1);
    await f.usage.stop();
    expect(await f.usage.snapshot(target())).toBeUndefined();
  });
});

async function installAgy(scenario: Record<string, unknown>) {
  const root = await mkdtemp(resolve(process.cwd(), "node_modules/.antigravity-usage-")); roots.push(root);
  const bin = resolve(root, "bin");
  await mkdir(bin, { recursive: true });
  await mkdir(resolve(root, ".gemini", "antigravity-cli"), { recursive: true });
  await writeFile(resolve(root, ".gemini", "antigravity-cli", "settings.json"), "{}", { mode: 0o600 });
  const agy = resolve(bin, "agy");
  await writeFile(agy, `#!${process.execPath}\n${await readFile(fake, "utf8")}`); await chmod(agy, 0o755);
  await writeFile(resolve(bin, "scenario.json"), JSON.stringify(scenario));
  const config = { subagents: { enabled: true, antigravity: { command: agy } } } as unknown as MonoAgentConfig;
  const env = { PATH: "/usr/bin:/bin", HOME: root, OPENAI_API_KEY: "sk-fictional-must-not-leak", GEMINI_API_KEY: "fictional-must-not-leak" };
  const starts = async () => (await readFile(resolve(bin, "starts.jsonl"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { root, agy, config, env, starts };
}

describe("supervised agy usage read", () => {
  it("runs exactly `agy usage --json` with a minimal environment in an empty scratch folder and keeps stderr out", async () => {
    const f = await installAgy({ stdout: usageBody() });
    const result = await readAntigravityUsage(f.config, { blocked: false }, f.env);
    expect(result.status).toBe("ok");
    expect(parseAntigravityUsage((result as { stdout: string }).stdout)).toHaveLength(4);
    expect((result as { stdout: string }).stdout).not.toContain("fictional diagnostics");
    const [start] = await f.starts();
    expect(start.argv).toEqual(["usage", "--json"]);
    expect(start.argv.join(" ")).not.toMatch(/telemetry|settings/u);
    expect(start.cwd).not.toBe(f.root);
    expect(start.cwdEntries).toEqual([]);
    expect(start.envKeys).not.toContain("OPENAI_API_KEY");
    expect(start.envKeys).not.toContain("GEMINI_API_KEY");
    expect(start.envKeys).toEqual(expect.arrayContaining(["HOME", "PATH", "NO_COLOR", "TERM"]));
  });

  it.each([
    ["a non-zero exit", { stdout: usageBody(), exitCode: 3 }, "failed"],
    ["oversized output", { bytes: 200 * 1024 }, "oversized"],
  ])("reports %s as unavailable", async (_name, scenario, reason) => {
    const f = await installAgy(scenario);
    expect(await readAntigravityUsage(f.config, { blocked: false }, f.env)).toEqual({ status: "unavailable", reason });
  });

  it("stops a CLI that outlives the short timeout", async () => {
    const f = await installAgy({ stdout: usageBody(), delayMs: 10_000 });
    const started = Date.now();
    expect(await readAntigravityUsage(f.config, { blocked: false }, f.env, { timeoutMs: 300 })).toEqual({ status: "unavailable", reason: "timeout" });
    expect(Date.now() - started).toBeLessThan(8_000);
  });

  it("runs nothing without the CLI, the agent's sandbox or a launchable executable", async () => {
    const f = await installAgy({ stdout: usageBody() });
    const missing = { subagents: { antigravity: { command: resolve(f.root, "bin", "missing-agy") } } } as unknown as MonoAgentConfig;
    expect(await readAntigravityUsage(missing, { blocked: false }, f.env)).toEqual({ status: "unavailable", reason: "not-found" });
    expect(await readAntigravityUsage(f.config, { blocked: true }, f.env)).toEqual({ status: "unavailable", reason: "sandbox" });
    expect(await readAntigravityUsage(f.config, undefined, f.env)).toEqual({ status: "unavailable", reason: "sandbox" });
    expect(await f.starts()).toEqual([]);
    await writeFile(f.agy, "#!/nonexistent/fictional-interpreter\n"); await chmod(f.agy, 0o755);
    expect(await readAntigravityUsage(f.config, { blocked: false }, f.env)).toEqual({ status: "unavailable", reason: "failed" });
  });
});

const scopeConfig = (subagents: unknown) => ({ runtime: { model: { provider: "openai", model: "fictional" }, fallbacks: [] }, subagents } as unknown as MonoAgentConfig);
const input = { cwd: "/synthetic", configPath: "/synthetic/config.json", env: {} };
describe("Antigravity usage activation", () => {
  const empty = { snapshot: vi.fn(async () => ({ schema: PROVIDER_USAGE_SCHEMA, providers: [] })), refresh: vi.fn(async () => ({ schema: PROVIDER_USAGE_SCHEMA, providers: [] })),
    history: vi.fn(async () => ({ schema: "mono-agent.provider-usage-history.v1" as const, from: "", to: "", bucket: "day" as const, timeZone: "UTC", retentionDays: 90 as const, storage: "ready" as const, providers: [] })),
    clearHistory: vi.fn(async () => undefined) };
  const reading = (value: ProviderUsage) => ({ snapshot: vi.fn(async () => value), refresh: vi.fn(async () => value) });
  const value: ProviderUsage = { providerId: "antigravity", label: "Antigravity", windows: [], fetchedAt: "2030-01-05T00:00:00.000Z", stale: false,
    error: { code: "unavailable", message: "Provider usage is unavailable." } };
  const approved = [{ name: "flash", harness: "antigravity-cli", model: "fictional-flash" }];

  it("lists Antigravity only while enabled subagents approve an Antigravity CLI model", async () => {
    for (const [subagents, shown] of [
      [{ enabled: true, models: approved }, true],
      [{ enabled: false, models: approved }, false],
      [{ enabled: true, models: [{ name: "local", harness: "native", model: { provider: "openai", model: "fictional" } }] }, false],
      [undefined, false],
    ] as const) {
      const antigravity = reading(value);
      const usage = createAgentProviderUsage({ config: scopeConfig(subagents), drivers: [], input, service: empty, antigravity });
      expect((await usage.snapshot()).providers.map((p) => p.providerId)).toEqual(shown ? ["antigravity"] : []);
      expect((await usage.refresh("antigravity")).providers.map((p) => p.providerId)).toEqual(shown ? ["antigravity"] : []);
      expect(antigravity.snapshot).toHaveBeenCalledTimes(shown ? 1 : 0);
      expect(antigravity.refresh).toHaveBeenCalledTimes(shown ? 1 : 0);
    }
  });

  it("never sends Antigravity to quota history", async () => {
    const usage = createAgentProviderUsage({ config: scopeConfig({ enabled: true, models: approved }), drivers: [], input, service: empty, antigravity: reading(value) });
    await usage.history!({ from: "2030-01-01T00:00:00.000Z", to: "2030-01-02T00:00:00.000Z", bucket: "day", timeZone: "UTC", provider: "antigravity" });
    await usage.clearHistory!("antigravity");
    expect(empty.history).not.toHaveBeenCalled();
    expect(empty.clearHistory).not.toHaveBeenCalled();
  });
});

describe("ProviderUsage tool with Antigravity", () => {
  it("returns the Antigravity windows and projects only those with a reported reset", async () => {
    const f = service([ok()], Date.parse("2030-01-05T00:00:00Z"));
    const operator = createAgentProviderUsage({ config: scopeConfig({ enabled: true, models: [{ name: "flash", harness: "antigravity-cli", model: "fictional-flash" }] }),
      drivers: [], input, service: { snapshot: async () => ({ schema: PROVIDER_USAGE_SCHEMA, providers: [] }), refresh: async () => ({ schema: PROVIDER_USAGE_SCHEMA, providers: [] }) },
      antigravity: { snapshot: () => f.usage.snapshot(target()), refresh: () => f.usage.refresh(target()) } });
    const request: ConversationHarnessRuntimeOptionsInput = { request: { conversationId: "telegram:fixture", userMessage: "Quota?", abortSignal: new AbortController().signal }, runId: "fixture-run", context: {} as never };
    const bound = await createProviderUsageRuntimeExtension(operator, { allowedTools: ["ProviderUsage"] })(request);
    const spec = (bound.runtimeOptions?.mcpServers as Record<string, { url: string }>)["mono-agent-provider-usage"]!;
    const client = new Client({ name: "synthetic-test", version: "1" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(spec.url)) as never);
      expect((await client.listTools()).tools[0]?.description).toMatch(/Antigravity .*agy usage/u);
      const result = (await client.callTool({ name: "ProviderUsage", arguments: { provider: "antigravity" } })).structuredContent as Record<string, any>;
      expect(result.providers.map((p: ProviderUsage) => [p.providerId, p.windows.map((w) => w.kind)])).toEqual([["antigravity", ["gemini-5h", "gemini-weekly", "claude-gpt-5h", "claude-gpt-weekly"]]]);
      expect(result.projection.providers).toEqual([{ providerId: "antigravity", anchor: "2030-01-05T00:00:00.000Z",
        windows: [expect.objectContaining({ kind: "gemini-5h" }), expect.objectContaining({ kind: "gemini-weekly" })] }]);
    } finally { await client.close(); await bound.cleanup?.(); }
  });
});

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const usageTarget = (f: Awaited<ReturnType<typeof installAgy>>): AntigravityUsageTarget => ({ config: f.config, env: f.env, sandbox: () => ({ blocked: false }) });

describe("Antigravity usage deadlines and shutdown", () => {
  it("returns a stalled CLI as a timeout beside a healthy Pi provider, inside the console's 15 s deadline", async () => {
    const f = await installAgy({ stdout: usageBody(), delayMs: 60_000 });
    const credential = { type: "oauth", access: "fictional-access", refresh: "fictional-refresh", expires: Date.now() + 86_400_000 };
    const pi = createProviderUsageService({ copilotCredential: async () => undefined,
      resolver: Object.assign(vi.fn(), { readCredential: async (id: string) => id === "anthropic" ? credential : undefined }) as never,
      fetch: (async () => Response.json({ five_hour: { utilization: 20 } })) as never });
    const antigravity = createAntigravityUsageService();
    const config = { runtime: { model: parseMonoRuntimeModelReference("anthropic:fictional"), fallbacks: [] }, providers: { piAuthPath: resolve(f.root, "auth.json") },
      subagents: { enabled: true, antigravity: { command: f.agy }, models: [{ name: "flash", harness: "antigravity-cli", model: "fictional-flash" }] } } as unknown as MonoAgentConfig;
    const usage = createAgentProviderUsage({ config, drivers: [], input, service: pi,
      antigravity: { snapshot: () => antigravity.snapshot(usageTarget(f)), refresh: () => antigravity.refresh(usageTarget(f)) } });
    try {
      expect(ANTIGRAVITY_USAGE_TIMEOUT_MS).toBeLessThanOrEqual(10_000);
      const started = Date.now();
      const snapshot = await usage.snapshot();
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThan(13_000);
      expect(snapshot.providers.map((p) => [p.providerId, p.error?.code])).toEqual([["anthropic", undefined], ["antigravity", "timeout"]]);
      expect(snapshot.providers[1]!.windows).toEqual([]);
      const [start] = await f.starts();
      expect(alive(start.pid)).toBe(false);
      expect(existsSync(start.cwd)).toBe(false);
    } finally { await pi.stop(); await antigravity.stop(); }
  }, 20_000);

  it("bounds slow preparation at the caller's deadline beside a healthy Pi provider, and lets the read fill the cache", async () => {
    const f = await installAgy({ stdout: usageBody() });
    const credential = { type: "oauth", access: "fictional-access", refresh: "fictional-refresh", expires: Date.now() + 86_400_000 };
    const pi = createProviderUsageService({ copilotCredential: async () => undefined,
      resolver: Object.assign(vi.fn(), { readCredential: async (id: string) => id === "anthropic" ? credential : undefined }) as never,
      fetch: (async () => Response.json({ five_hour: { utilization: 20 } })) as never });
    const antigravity = createAntigravityUsageService();
    // Stand-in for a slow sandbox boundary or proof: nothing has started when the caller's deadline passes.
    const slow: AntigravityUsageTarget = { ...usageTarget(f), sandbox: () => new Promise((done) => setTimeout(() => done({ blocked: false }), 12_000)) };
    const config = { runtime: { model: parseMonoRuntimeModelReference("anthropic:fictional"), fallbacks: [] }, providers: { piAuthPath: resolve(f.root, "auth.json") },
      subagents: { enabled: true, antigravity: { command: f.agy }, models: [{ name: "flash", harness: "antigravity-cli", model: "fictional-flash" }] } } as unknown as MonoAgentConfig;
    const usage = createAgentProviderUsage({ config, drivers: [], input, service: pi,
      antigravity: { snapshot: () => antigravity.snapshot(slow), refresh: () => antigravity.refresh(slow) } });
    try {
      expect(ANTIGRAVITY_USAGE_DEADLINE_MS).toBeLessThanOrEqual(12_000);
      const started = Date.now();
      const snapshot = await usage.refresh();
      expect(Date.now() - started).toBeLessThan(ANTIGRAVITY_USAGE_DEADLINE_MS + 1_000);
      expect(snapshot.providers.map((p) => [p.providerId, p.error?.code, p.windows.length])).toEqual([["anthropic", undefined, 1], ["antigravity", "timeout", 0]]);
      // The single flight keeps running and publishes its result for the next read.
      await vi.waitFor(async () => expect(await f.starts()).toHaveLength(1), { timeout: 5_000 });
      await vi.waitFor(async () => expect((await antigravity.snapshot(slow))?.error).toBeUndefined(), { timeout: 5_000 });
      expect((await antigravity.snapshot(slow))?.windows).toHaveLength(4);
      expect(await f.starts()).toHaveLength(1);
    } finally { await pi.stop(); await antigravity.stop(); }
  }, 25_000);

  it("creates no process when stopped during sandbox preparation, and cleans the preparation up", async () => {
    const f = await installAgy({ stdout: usageBody() });
    let release!: () => void;
    const prepared = new Promise<void>((done) => { release = done; });
    const cleanup = vi.fn(async () => undefined);
    const preparing = vi.fn();
    const engine = { id: "srt", isAvailable: async () => true,
      prepareCommand: async (spec: { command: string; args?: readonly string[]; cwd?: string; env?: Record<string, string> }) => {
        preparing(); await prepared;
        return { ...spec, args: spec.args ?? [], cwd: spec.cwd!, sandboxed: true, cleanup };
      } };
    const policy = createSandboxPolicy({ root: f.root, readableRoots: [f.root] });
    const stop = new AbortController();
    const before = runner.started;
    const reading = readAntigravityUsage(f.config, { blocked: false, policy, engine: engine as never }, f.env, { signal: stop.signal });
    await vi.waitFor(() => expect(preparing).toHaveBeenCalledOnce());
    stop.abort();
    release();
    expect(await reading).toEqual({ status: "unavailable", reason: "failed" });
    expect(cleanup).toHaveBeenCalledOnce();
    expect(runner.started).toBe(before);
    expect(await f.starts()).toEqual([]);
  });

  it("stop cancels an in-flight read, waits for its group and scratch cleanup, and never launches again", async () => {
    const f = await installAgy({ stdout: usageBody(), delayMs: 60_000 });
    const antigravity = createAntigravityUsageService();
    const pending = antigravity.snapshot(usageTarget(f));
    await vi.waitFor(async () => expect(await f.starts()).toHaveLength(1), { timeout: 5_000 });
    const [start] = await f.starts();
    expect(alive(start.pid)).toBe(true);
    const stopping = Date.now();
    await antigravity.stop();
    expect(Date.now() - stopping).toBeLessThan(3_500);
    expect(await pending).toBeUndefined();
    expect(alive(start.pid)).toBe(false);
    expect(existsSync(start.cwd)).toBe(false);
    expect(await antigravity.snapshot(usageTarget(f))).toBeUndefined();
    expect(await antigravity.refresh(usageTarget(f))).toBeUndefined();
    expect(await f.starts()).toHaveLength(1);
  }, 15_000);
});
