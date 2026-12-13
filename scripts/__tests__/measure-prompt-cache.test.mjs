import { collectRun } from "../measure-prompt-cache.mjs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { setImmediate } from "node:timers";
import { afterAll, afterEach, describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
const script = join(root, "scripts", "measure-prompt-cache.mjs");
const benchmarkRoot = join(root, ".mono-agent", "cache-benchmark");
mkdirSync(benchmarkRoot, { recursive: true });
const outputs = mkdtempSync(join(benchmarkRoot, "test-output-"));
afterAll(() => rmSync(outputs, { recursive: true, force: true }));
// These synchronous, mostly spawnSync, cases never let the worker event loop run on their own,
// so under load Vitest's 60 s worker RPC replies went unread. Yield one real macrotask.
afterEach(() => new Promise((resolve) => setImmediate(resolve)));

const stateDirs = () => readdirSync(benchmarkRoot).filter((name) => name.startsWith("state-")).sort();

function runScenario(scenario, extra = []) {
  const output = join(outputs, `${scenario}.json`);
  const before = stateDirs();
  const child = spawnSync(process.execPath, ["--import", join(root, "scripts/__tests__/fixtures/reject-account-home.mjs"), script, "--dry-run", "--scenario", scenario, "--turns", "2", "--fixture-tokens", "1024", "--output", output, ...extra], { cwd: root, encoding: "utf8", timeout: 30_000 });
  expect(child.status, child.stderr).toBe(0);
  expect(stateDirs()).toEqual(before);
  return { report: JSON.parse(readFileSync(output, "utf8")), stdout: child.stdout };
}

describe("prompt cache measurement", () => {
  it("drives real configured harness/runtime/Pi-faux assembly and reports observed events", () => {
    const { report, stdout } = runScenario("multi-turn");
    expect(report).toMatchObject({ schema: 3, mode: "dry-run", scenario: "multi-turn", model: "benchmark-faux:cache-model" });
    expect(report.runs).toHaveLength(2);
    const first = report.runs[0].requests[0];
    const second = report.runs[1].requests[0];
    expect(first).toMatchObject({ supported: true, payloadFamily: "openai-responses", toolDefinitionCount: 1, historyMode: "fresh", costSource: "pi_usage" });
    expect(report.runs[1].historyMode).toBe("provider-session");
    expect(report.runs.flatMap((run) => run.contextUsageSnapshots).some((usage) => usage.cacheRead > 0)).toBe(true);
    // #759 keeps system instructions stable while the per-turn message history grows.
    expect(first.systemBytes).toBeGreaterThan(0);
    expect(first.systemFingerprint).toMatch(/^[a-f0-9]{16}$/u);
    expect(second.systemFingerprint).toBe(first.systemFingerprint);
    expect(second.toolDefinitionsFingerprint).toBe(first.toolDefinitionsFingerprint);
    expect(first.messageCount).toBeGreaterThan(0);
    expect(second.messageCount).toBeGreaterThan(first.messageCount);
    expect(second.toolDefinitionCount).toBe(1);
    expect(JSON.stringify(report)).not.toContain("Read fixture.txt");
    expect(stdout).not.toContain("cache-fixture-");
  });

  it.each([
    ["durable-reopen", []],
    ["stateless", []],
    ["concurrent", ["--conversations", "2"]],
    ["recall-changing", []],
    ["capability-change", []],
  ])("executes the %s control through the same scenario runner", (scenario, extra) => {
    const { report } = runScenario(scenario, extra);
    expect(report.runs.length).toBeGreaterThanOrEqual(2);
    if (scenario === "durable-reopen") expect(report.runs[1].historyReplayEvents).toContainEqual(expect.objectContaining({ kind: "canonical_history_replay" }));
    if (scenario === "recall-changing") expect(report.runs.flatMap((run) => run.controlEvents).filter((event) => event.type === "memory_recalled")).toHaveLength(2);
    if (scenario === "capability-change") expect(report.runs[1].requests[0].toolDefinitionCount).toBe(0);
  });

  it("reports argument validation failures without an uncaught-exception trailer", () => {
    const child = spawnSync(process.execPath, [script, "--dry-run", "--scenario", "unknown"], { cwd: root, encoding: "utf8", timeout: 10_000 });
    expect(child.status).toBe(1);
    expect(child.stderr).toContain("Unknown scenario: unknown");
    expect(child.stderr).not.toMatch(/Node\.js v\d+|^\s+at /mu);
    expect(child.stdout).toBe("");
  });

  it("refuses live mode before provider dispatch when authorization is incomplete", () => {
    const child = spawnSync(process.execPath, [script, "--live", "--scenario", "multi-turn", "--model", "openai:gpt-test", "--transport", "sse"], { cwd: root, encoding: "utf8", timeout: 10_000 });
    expect(child.status).toBe(1);
    expect(child.stderr).toContain("positive --spend-ceiling-usd");
    expect(child.stdout).toBe("");
  });

  it("requires the selected provider to exist in an explicitly named Pi auth file", () => {
    const authPath = join(outputs, "wrong-provider-auth.json");
    writeFileSync(authPath, '{"anthropic":{"type":"oauth"}}\n', { mode: 0o600 });
    const child = spawnSync(process.execPath, [script, "--live", "--scenario", "multi-turn", "--model", "openai:gpt-test", "--transport", "sse", "--spend-ceiling-usd", "1", "--authorize-spend=YES", "--pi-auth", authPath], { cwd: root, encoding: "utf8", timeout: 10_000 });
    expect(child.status).toBe(1);
    expect(child.stderr).toContain("no credential for the selected provider");
    expect(child.stdout).toBe("");
  });

  it("rejects a populated environment variable that Pi does not map to the selected provider", () => {
    const child = spawnSync(process.execPath, [script, "--live", "--scenario", "multi-turn", "--model", "openai:gpt-test", "--transport", "sse", "--spend-ceiling-usd", "1", "--authorize-spend=YES", "--credential-env", "CACHE_SMOKE_SECRET"], {
      cwd: root,
      encoding: "utf8",
      timeout: 10_000,
      env: { ...process.env, CACHE_SMOKE_SECRET: "mismatched-benchmark-secret" },
    });
    expect(child.status).toBe(1);
    expect(child.stderr).toContain("is not Pi's active API-key source for the selected provider");
    expect(child.stderr).not.toMatch(/Node\.js v\d+|^\s+at /mu);
    expect(child.stderr).not.toContain("mismatched-benchmark-secret");
    expect(child.stdout).toBe("");
  });

  it("accepts Pi's selected environment source, then refuses before any live dispatch or state creation", () => {
    const output = join(outputs, "live-must-not-exist.json");
    const before = stateDirs();
    const child = spawnSync(process.execPath, [script, "--live", "--scenario", "multi-turn", "--model", "openai:gpt-test", "--transport", "sse", "--spend-ceiling-usd", "1", "--authorize-spend=YES", "--credential-env", "OPENAI_API_KEY", "--output", output], {
      cwd: root,
      encoding: "utf8",
      timeout: 10_000,
      env: { ...process.env, OPENAI_API_KEY: "positive-benchmark-secret" },
    });
    expect(child.status).toBe(1);
    expect(child.stderr).toContain("cannot be enforced before dispatch");
    expect(child.stderr).not.toMatch(/Node\.js v\d+|^\s+at /mu);
    expect(child.stderr).not.toContain("positive-benchmark-secret");
    expect(child.stdout).toBe("");
    expect(existsSync(output)).toBe(false);
    expect(stateDirs()).toEqual(before);
  });
});


it("counts reconstructed boundaries, separates retained resumes and preserves unknown legacy events", () => {
  const run = collectRun([
    { type: "session_boundary", kind: "resume_replay", reason: "model_change", context: "reconstructed" },
    { type: "session_boundary", kind: "resume_replay", reason: "cancelled_turn_resume", context: "retained" },
    { type: "session_boundary", kind: "resume_replay", reason: "legacy" },
    { type: "session_boundary", kind: "resume_replay", reason: "model_change", context: "handoff" },
    { type: "session_boundary", kind: "isolated", context: "reconstructed" },
  ], { metadata: {} }, {});
  expect(run.reseedEvents).toHaveLength(2);
  expect(run.retainedResumeEvents).toMatchObject([{ reason: "cancelled_turn_resume" }]);
  expect(run.handoffEvents).toMatchObject([{ context: "handoff" }]);
  expect(run.unclassifiedBoundaryEvents).toMatchObject([{ reason: "legacy" }]);
});

it("lets the worker event loop run after each synchronous case", ({ onTestFinished }) => {
  let ran = false;
  setImmediate(() => { ran = true; });
  // onTestFinished runs after afterEach, so this only passes if afterEach yielded a macrotask.
  onTestFinished(() => { expect(ran).toBe(true); });
});
