import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createJsonlRunRecorder } from "@mono-agent/observability";
import { KNOWN_ARTIFACT_FAILURE_KINDS } from "../../packages/observability/src/summary-schema.js";
import { recordedCost } from "../../packages/observability/src/recorded-cost.js";
import {
  KNOWN_FAILURE_KINDS, MANIFEST_SCHEMA, TOOL_STATES, compareHarnessTrials, formatComparison, runCost,
} from "../compare-harness-trials.mjs";

const script = resolve("scripts/compare-harness-trials.mjs");
const example = resolve("scripts/fixtures/harness-comparison/manifest.json");
const temporary = [];
afterEach(async () => { await Promise.all(temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
// The directory name itself is private-looking: paths must never reach a report or error.
// Scratch lives under the OS temp parent: an untracked directory in the checkout
// would make concurrent clean-source checks observe a dirty tree.
async function temp() { const dir = await mkdtemp(join(tmpdir(), ".harness-compare-test-PRIVATE-PATH-")); temporary.push(dir); return dir; }

const summary = (id, overrides = {}) => ({
  runId: `run-${id}`, conversationId: `chat-${id}`, status: "succeeded", startedAt: "2030-01-01T09:00:00.000Z",
  durationMs: 10_000, usage: { input_tokens: 100, cache_read_tokens: 900, cache_write_tokens: 50, output_tokens: 20, cost_usd: 0.01 },
  model: "fixture:model", effort: "medium", capabilitiesUsed: { subagent_invoked: false }, diagnostics: { context_tool_schema_tokens: 2000 },
  ...overrides,
});
const timing = (name, state = "success", extra = {}) => ({ type: "tool_timing", tool_use_id: "t", name, is_error: state !== "success", tool_lifecycle: { state }, ...extra });
async function writeRun(dir, id, overrides = {}, events = [timing("Read")]) {
  await mkdir(join(dir, "runs"), { recursive: true });
  await writeFile(join(dir, "runs", `${id}.summary.json`), JSON.stringify(summary(id, overrides)));
  if (events !== null) await writeFile(join(dir, "runs", `${id}.events.jsonl`), events.map((event) => typeof event === "string" ? event : JSON.stringify(event)).join("\n"));
  return `runs/${id}.summary.json`;
}
async function writeManifest(dir, trials, extra = {}) {
  const path = join(dir, "manifest.json");
  await writeFile(path, JSON.stringify({ schema: MANIFEST_SCHEMA, trials, ...extra }));
  return path;
}
const trial = (caseId, arm, runs, verdict = "pass", repeat = 1) => ({ case: caseId, arm, repeat, runs, verdict });

describe("synthetic example", () => {
  it("separates outcomes, runtime, delegation, duration, cost coverage and tool-schema estimates", async () => {
    const report = await compareHarnessTrials({ manifest: example });
    expect(report.coverage).toMatchObject({ trials: 9, keys: 5, completePairs: 4, excludedPairs: 1, exclusions: { unpaired: 1 } });
    expect(report.summary.quality).toEqual({ improved: 1, regressed: 1, both_pass: 1, both_fail: 0, unknown: 1 });
    expect(report.summary.regressedCases).toEqual(["tool-error-recovery#1"]);
    expect(report.summary.baseline).toMatchObject({ runtimeSucceeded: 4, blockers: { provider_unavailable: 1 }, recovery: { recovered: 1, none_needed: 3 } });
    expect(report.summary.baseline.tools).toEqual({ calls: 12, errors: 1 }); // exit_nonzero with is_error:false
    expect(report.summary.candidate.delegation).toMatchObject({ observed: 2, notObserved: 2, unknown: 0, launches: 3, detached: 1, failedAttempts: 0 });
    expect(report.summary.costUsd).toEqual({ pairs: 3, baseline: 0.14, candidate: 0.17, delta: 0.03 });
    expect(report.summary.candidate.cost).toEqual({ priced: 3, unknown: 1, missing: 0, parentOnly: 1, unverifiedScope: 0 });
    expect(report.pairs.find((pair) => pair.case === "multi-file-fix").candidate.cost).toEqual({ state: "unknown", usd: null, knownFloorUsd: 0.12, scope: "parent_only" });
    expect(report.summary.candidate.toolDefinitionsMaxPerRequest).toEqual({ medianOfTrials: 14, coverage: 1 });
    const text = execFileSync(process.execPath, [script, "--manifest", example], { encoding: "utf8" });
    expect(text).toContain("regressions: tool-error-recovery#1");
    expect(text).toContain("unknown(>=0.12) parent-only");
    expect(text).toContain("not billed");
    expect(JSON.parse(execFileSync(process.execPath, [script, "--manifest", example, "--json"], { encoding: "utf8" })).summary.quality.regressed).toBe(1);
  });
});

describe("privacy", () => {
  it("never emits prompts, arguments, ids, paths, models, raw errors or unknown failure strings", async () => {
    const dir = await temp();
    const secret = {
      runId: "PRIVATE-RUN-ID", conversationId: "PRIVATE-CONVERSATION", providerSessionId: "PRIVATE-SESSION",
      userInput: "PRIVATE-PROMPT", systemPrompt: "PRIVATE-SYSTEM", model: "PRIVATE-MODEL", effort: "PRIVATE-EFFORT",
      error: "PRIVATE-ERROR sk-PRIVATE", status: "failed", failureKind: "PRIVATE-KIND", source: "PRIVATE-SOURCE", sourceDetail: "PRIVATE-DETAIL",
      cancellationReason: { failureKind: "PRIVATE-CANCEL", code: "PRIVATE-CODE", notice: "PRIVATE-NOTICE" },
      failoverHistory: [{ model: "PRIVATE-FAILOVER-MODEL", failureKind: "PRIVATE-FAILOVER", requestId: "PRIVATE-REQUEST" }],
      runtimeWarnings: [{ message: "PRIVATE-WARNING" }],
    };
    const events = [
      timing("mcp__PRIVATE_SERVER__tool", "PRIVATE-STATE", { arguments: { path: "/PRIVATE/path" }, code: "PRIVATE-CODE" }),
      { type: "user", message: { content: [{ type: "tool_result", content: "PRIVATE-RESULT" }] } },
      { type: "subagent_activity", phase: "agent_started", subagent: { id: "PRIVATE-AGENT", name: "PRIVATE-NAME" }, arguments: { prompt: "PRIVATE-CHILD-PROMPT" } },
    ];
    const manifest = await writeManifest(dir, [
      trial("private-case", "baseline", [await writeRun(dir, "a", secret, events)]),
      trial("private-case", "candidate", [await writeRun(dir, "b", { ...secret, runId: "PRIVATE-RUN-ID-2" }, events)]),
      trial("broken", "baseline", ["runs/PRIVATE-missing.summary.json"]),
      trial("broken", "candidate", ["runs/corrupt.summary.json"]),
    ]);
    await writeFile(join(dir, "runs", "corrupt.summary.json"), "{PRIVATE-BROKEN");
    const report = await compareHarnessTrials({ manifest });
    const pair = report.pairs.find((row) => row.case === "private-case");
    expect(pair.baseline.blockers).toEqual({ unclassified_failed: 1 });
    expect(pair.baseline.tools.states).toEqual({ unknown: 1 });
    expect(report.pairs.find((row) => row.case === "broken").exclusionReasons).toEqual(["malformed_summary", "missing_summary"]);
    const outputs = [JSON.stringify(report), formatComparison(report),
      execFileSync(process.execPath, [script, "--manifest", manifest, "--json"], { encoding: "utf8" })];
    for (const output of outputs) expect(output).not.toMatch(/PRIVATE|sk-|\/runs\/|harness-compare-test/u);
  });

  it("keeps CLI errors fixed and content-free", async () => {
    const dir = await temp();
    const cases = [
      [[], "Usage"],
      [["--manifest", join(dir, "PRIVATE-absent.json")], "Manifest is unreadable."],
      [["--manifest", await writeFile(join(dir, "bad.json"), "{PRIVATE-JSON").then(() => join(dir, "bad.json"))], "Manifest is not valid JSON."],
      [["--manifest", await writeManifest(dir, [trial("PRIVATE-Case", "baseline", ["a.summary.json"])])], "trials[0].case"],
      [["--manifest", example, "--PRIVATE-flag"], "Usage"],
    ];
    for (const [args, message] of cases) {
      const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(message);
      expect(result.stderr).not.toMatch(/PRIVATE|harness-compare-test/u);
    }
  });
});

describe("cost and usage evidence", () => {
  it("matches the recorder's cost precedence and never treats unknown as zero", () => {
    const shapes = [
      {}, { usage: { cost_usd: 0 } }, { usage: { cost_usd: 0.5 } }, { usage: { cost_usd: null, known_cost_usd: 0.2 } },
      { cost: { cumulativeUsd: null, knownCostUsd: 0.3 }, usage: { cost_usd: 9 } }, { cost: { cumulativeUsd: 1.25 } },
      { cost: { totalUsd: null }, usage: { cost_usd: 2 } }, { cost: { totalUsd: 0.4 }, usage: { cost_usd: 2 } },
      { usage: { cost_usd: -1 } }, { usage: { cost_usd: "0.5" } }, { cost: "PRIVATE", usage: null },
    ];
    for (const shape of shapes) expect(runCost(shape)).toEqual(recordedCost(shape));
  });

  it("compares cost only over pairs priced on both arms and keeps unknown and missing apart", async () => {
    const dir = await temp();
    const manifest = await writeManifest(dir, [
      trial("priced", "baseline", [await writeRun(dir, "p-b", { usage: { input_tokens: 10, cost_usd: 0.1 } })]),
      trial("priced", "candidate", [await writeRun(dir, "p-c", { usage: { input_tokens: 20, cost_usd: 0.3 } })]),
      trial("unknown", "baseline", [await writeRun(dir, "u-b", { usage: { cost_usd: 5 } })]),
      trial("unknown", "candidate", [await writeRun(dir, "u-c1", { usage: { cost_usd: 1 } }), await writeRun(dir, "u-c2", { usage: { cost_usd: null, known_cost_usd: 0.25 } })]),
      trial("missing", "baseline", [await writeRun(dir, "m-b", { usage: { cost_usd: 7 } })]),
      trial("missing", "candidate", [await writeRun(dir, "m-c", { usage: {} })]),
    ]);
    const report = await compareHarnessTrials({ manifest });
    expect(report.summary.costUsd).toEqual({ pairs: 1, baseline: 0.1, candidate: 0.3, delta: 0.2 });
    expect(report.summary.candidate.cost).toEqual({ priced: 1, unknown: 1, missing: 1, parentOnly: 0, unverifiedScope: 0 });
    const byCase = Object.fromEntries(report.pairs.map((pair) => [pair.case, pair]));
    expect(byCase.unknown.candidate.cost).toEqual({ state: "unknown", usd: null, knownFloorUsd: 1.25, scope: "complete" });
    expect(byCase.missing.candidate.cost).toMatchObject({ state: "missing", usd: null });
    expect(byCase.missing.candidate.tokens.input).toBeNull();
    expect(report.summary.billableTokens.input).toEqual({ pairs: 1, baseline: 10, candidate: 20, delta: 10 });
  });

  it("reads real recorder artifacts without double counting folded child usage", async () => {
    const dir = await temp();
    const recorder = createJsonlRunRecorder({ artifactDir: join(dir, "runs"), runId: "recorded", conversationId: "chat", userInput: "PRIVATE-PROMPT", clock: () => 0 });
    recorder.onEvent(timing("Agent"));
    recorder.onEvent(timing("Read", "error"));
    await recorder.finish({
      usage: { input_tokens: 400, output_tokens: 40, cache_read_tokens: 1000, cache_creation_tokens: 60, cache_write_tokens: 60, cost_usd: 0.09 },
      capabilitiesUsed: { subagent_invoked: true }, diagnostics: { context_tool_schema_tokens: 3100 }, model: "fixture:model",
    });
    const baseline = await writeRun(dir, "baseline");
    const manifest = await writeManifest(dir, [trial("recorded", "baseline", [baseline]), trial("recorded", "candidate", ["runs/recorded.summary.json"])]);
    const report = await compareHarnessTrials({ manifest });
    expect(report.pairs[0].candidate).toMatchObject({
      runtime: "succeeded", tokens: { input: 400, cacheRead: 1000, cacheWrite: 60, output: 40 }, cost: { state: "priced", usd: 0.09 },
      eventsComplete: true, delegation: { observed: true, launches: 1, detached: 0 }, tools: { calls: 2, errors: 1 }, toolSchemaTokensMaxPerRequest: 3100, recovery: "recovered",
    });
    expect(report.pairs[0].routeMatched).toBeNull(); // the recorded run has no effort: unknown, not a mismatch
    expect(JSON.stringify(report)).not.toContain("PRIVATE");
  });
});

describe("pairing and data quality", () => {
  it("flags unpaired, duplicate, incomplete and malformed data and excludes it from deltas", async () => {
    const dir = await temp();
    const shared = await writeRun(dir, "shared");
    const manifest = await writeManifest(dir, [
      trial("ok", "baseline", [await writeRun(dir, "ok-b")]), trial("ok", "candidate", [await writeRun(dir, "ok-c")]),
      trial("only-baseline", "baseline", [await writeRun(dir, "solo")]),
      trial("dup-trial", "baseline", [await writeRun(dir, "d1")]), trial("dup-trial", "baseline", [await writeRun(dir, "d2")]),
      trial("dup-trial", "candidate", [await writeRun(dir, "d3")]),
      trial("dup-run", "baseline", [shared]), trial("dup-run", "candidate", [shared]),
      trial("dup-id", "baseline", [await writeRun(dir, "id-a", { runId: "same" })]), trial("dup-id", "candidate", [await writeRun(dir, "id-b", { runId: "same" })]),
      trial("running", "baseline", [await writeRun(dir, "r-b")]), trial("running", "candidate", [await writeRun(dir, "r-c", { status: "running" })]),
      trial("bad-shape", "baseline", [await writeRun(dir, "s-b", { durationMs: "slow" })]), trial("bad-shape", "candidate", [await writeRun(dir, "s-c")]),
      trial("bad-events", "baseline", [await writeRun(dir, "e-b", {}, ["{PRIVATE"])]), trial("bad-events", "candidate", [await writeRun(dir, "e-c", {}, null)]),
      trial("ok", "baseline", [await writeRun(dir, "ok-b2")], "fail", 2),
    ]);
    const report = await compareHarnessTrials({ manifest });
    const reasons = Object.fromEntries(report.pairs.map((pair) => [`${pair.case}#${pair.repeat}`, pair.exclusionReasons]));
    expect(reasons).toEqual({
      "bad-events#1": [], "bad-shape#1": ["malformed_summary"], "dup-id#1": ["duplicate_run"], "dup-run#1": ["duplicate_run"],
      "dup-trial#1": ["duplicate_trial"], "ok#1": [], "ok#2": ["unpaired"], "only-baseline#1": ["unpaired"], "running#1": ["incomplete_run"],
    });
    expect(report.coverage).toMatchObject({ completePairs: 2, warnings: { malformed_events: 1, missing_events: 1 } });
    const badEvents = report.pairs.find((pair) => pair.case === "bad-events");
    expect(badEvents.baseline).toMatchObject({ eventsComplete: false, delegation: { observed: null, launches: 0 }, recovery: "unknown", cost: { scope: "unverified" } });
    expect(badEvents.candidate.eventsComplete).toBe(false);
    expect(report.summary.costUsd.pairs).toBe(1); // only ok#1 has complete cost scope on both arms
    expect(report.summary.durationMs).toEqual({ pairs: 2, baseline: 20000, candidate: 20000, delta: 0 });
    expect(report.caveats.join("\n")).toContain("Only 2 complete pair(s)");
  });

  it("classifies blockers and recovery only from bounded structured fields", async () => {
    const dir = await temp();
    const manifest = await writeManifest(dir, [
      trial("recover", "baseline", [await writeRun(dir, "f1", { status: "failed", failureKind: "context_limit" }), await writeRun(dir, "f2")]),
      trial("recover", "candidate", [await writeRun(dir, "c1", { status: "interrupted" })], "fail"),
      trial("failover", "baseline", [await writeRun(dir, "fo", { failoverHistory: [{ failureKind: "provider_unavailable" }] })]),
      trial("failover", "candidate", [await writeRun(dir, "fc", { status: "cancelled", failureKind: "cancelled_user" })], null),
    ]);
    const report = await compareHarnessTrials({ manifest });
    const [failover, recover] = report.pairs;
    expect(recover.baseline).toMatchObject({ runtime: "succeeded", failedRuns: 1, blockers: { context_limit: 1 }, recovery: "recovered", verdict: "pass" });
    expect(recover.candidate).toMatchObject({ runtime: "interrupted", blockers: { unclassified_interrupted: 1 }, recovery: "not_recovered" });
    expect(recover.quality).toBe("regressed");
    expect(failover.baseline).toMatchObject({ failoverAttempts: 1, recovery: "recovered" });
    expect(failover.candidate.blockers).toEqual({ cancelled_user: 1 });
    expect(failover.quality).toBe("unknown");
  });

  it("rejects invalid manifests with field positions only", async () => {
    const dir = await temp();
    const invalid = [
      [{ schema: "other", trials: [] }, "schema"],
      [{ schema: MANIFEST_SCHEMA, trials: [] }, "trials must be"],
      [{ schema: MANIFEST_SCHEMA, arms: { baseline: "Has Spaces" }, trials: [trial("a", "baseline", ["x.summary.json"])] }, "arms.baseline"],
      [{ schema: MANIFEST_SCHEMA, trials: [trial("a", "control", ["x.summary.json"])] }, "trials[0].arm"],
      [{ schema: MANIFEST_SCHEMA, trials: [trial("a", "baseline", ["x.summary.json"], "maybe")] }, "trials[0].verdict"],
      [{ schema: MANIFEST_SCHEMA, trials: [trial("a", "baseline", ["notes.txt"])] }, "trials[0].runs"],
      [{ schema: MANIFEST_SCHEMA, trials: [trial("a", "baseline", ["x.summary.json"], "pass", 0)] }, "trials[0].repeat"],
    ];
    for (const [body, message] of invalid) {
      await writeFile(join(dir, "m.json"), JSON.stringify(body));
      await expect(compareHarnessTrials({ manifest: join(dir, "m.json") })).rejects.toThrow(message);
    }
    await expect(compareHarnessTrials({})).rejects.toThrow("nothing is scanned");
  });
});

describe("incomplete evidence", () => {
  it("reports pair-less totals as unknown, keeps measured zero and does not round prices first", async () => {
    const dir = await temp();
    const unpriced = { usage: { cost_usd: null }, eventCount: 1 };
    const manifest = await writeManifest(dir, [
      trial("unpriced", "baseline", [await writeRun(dir, "u-b", unpriced)]), trial("unpriced", "candidate", [await writeRun(dir, "u-c", unpriced)]),
    ]);
    const report = await compareHarnessTrials({ manifest });
    expect(report.summary.costUsd).toEqual({ pairs: 0, baseline: null, candidate: null, delta: null });
    expect(report.summary.billableTokens.input).toEqual({ pairs: 0, baseline: null, candidate: null, delta: null });
    expect(formatComparison(report)).toContain("Cost USD (priced, complete scope): unknown (no pair known on both arms)");
    const zero = await writeManifest(dir, [
      trial("tiny", "baseline", [await writeRun(dir, "t1", { usage: { cost_usd: 0.0000004 } }), await writeRun(dir, "t2", { usage: { cost_usd: 0.0000004 } })]),
      trial("tiny", "candidate", [await writeRun(dir, "z", { usage: { cost_usd: 0, input_tokens: 0 } })]),
    ]);
    const measured = await compareHarnessTrials({ manifest: zero });
    expect(measured.summary.costUsd).toEqual({ pairs: 1, baseline: 0.0000008, candidate: 0, delta: -0.0000008 });
    expect(measured.pairs[0].candidate.tokens.input).toBe(0);
  });

  it("counts failed terminal states once, even when is_error is false", async () => {
    const dir = await temp();
    const events = [timing("Exec", "success", { tool_lifecycle: { state: "exit_nonzero" }, exit_code: 1 }), timing("Read", "error"), timing("Read")];
    const manifest = await writeManifest(dir, [
      trial("exit", "baseline", [await writeRun(dir, "b", {}, events)]), trial("exit", "candidate", [await writeRun(dir, "c")]),
    ]);
    const { baseline } = (await compareHarnessTrials({ manifest })).pairs[0];
    expect(baseline.tools).toEqual({ calls: 3, errors: 2, states: { exit_nonzero: 1, error: 1, success: 1 } });
    expect(baseline.recovery).toBe("recovered");
  });

  it("withholds negative claims when the companion is short, empty or malformed", async () => {
    const dir = await temp();
    const manifest = await writeManifest(dir, [
      trial("empty", "baseline", [await writeRun(dir, "e", { eventCount: 1 }, [])]),
      trial("empty", "candidate", [await writeRun(dir, "s", { eventCount: 2 }, [timing("Read")])]),
      trial("shape", "baseline", [await writeRun(dir, "a", {}, ["[1]"])]),
      trial("shape", "candidate", [await writeRun(dir, "n", {}, [{ type: "tool_timing", is_error: false }, timing("Agent")])]),
    ]);
    const report = await compareHarnessTrials({ manifest });
    expect(report.coverage.warnings).toEqual({ event_count_mismatch: 2, malformed_events: 2 });
    const [empty, shape] = report.pairs;
    for (const side of [empty.baseline, empty.candidate, shape.baseline]) {
      expect(side).toMatchObject({ eventsComplete: false, delegation: { observed: null }, recovery: "unknown", cost: { scope: "unverified" } });
    }
    expect(shape.candidate.delegation).toMatchObject({ observed: true, launches: 1 }); // positive evidence survives
    expect(report.summary.costUsd.pairs).toBe(0);
    expect(formatComparison(report)).toContain("launches >=1");
  });

  it("keeps detached AgentManage receipts as positive evidence and refused calls as attempts", async () => {
    const dir = await temp();
    const manifest = await writeManifest(dir, [
      trial("detached", "baseline", [await writeRun(dir, "r", {}, [timing("Agent", "error"), timing("AgentManage")])]),
      trial("detached", "candidate", [await writeRun(dir, "no-events", {}, null),
        await writeRun(dir, "manage", {}, [timing("AgentManage", "success", { code: "background_started" })])]),
    ]);
    const { baseline, candidate } = (await compareHarnessTrials({ manifest })).pairs[0];
    expect(baseline.delegation).toEqual({ observed: false, launches: 0, detached: 0, failedAttempts: 1 });
    expect(candidate).toMatchObject({ eventsComplete: false, delegation: { observed: true, launches: 1, detached: 1 }, cost: { scope: "parent_only" } });
  });

  it("treats a missing model or effort as an unknown route", async () => {
    const dir = await temp();
    const manifest = await writeManifest(dir, [
      trial("same", "baseline", [await writeRun(dir, "s-b")]), trial("same", "candidate", [await writeRun(dir, "s-c")]),
      trial("other", "baseline", [await writeRun(dir, "o-b")]), trial("other", "candidate", [await writeRun(dir, "o-c", { effort: "high" })]),
      trial("no-effort", "baseline", [await writeRun(dir, "n-b", { effort: undefined })]), trial("no-effort", "candidate", [await writeRun(dir, "n-c", { effort: undefined })]),
    ]);
    const report = await compareHarnessTrials({ manifest });
    expect(Object.fromEntries(report.pairs.map((pair) => [pair.case, pair.routeMatched]))).toEqual({ same: true, other: false, "no-effort": null });
    expect(report.summary).toMatchObject({ routeMismatchPairs: 1, routeUnknownPairs: 1 });
  });
});

describe("contract parity", () => {
  it("mirrors the bounded failure-kind and tool-lifecycle vocabularies", async () => {
    expect([...KNOWN_FAILURE_KINDS]).toEqual([...KNOWN_ARTIFACT_FAILURE_KINDS]);
    const source = await readFile(resolve("packages/turn/src/contracts/events.ts"), "utf8");
    const union = source.match(/RuntimeToolLifecycleTerminalState = ([^;]+);/u)[1];
    expect([...TOOL_STATES]).toEqual([...union.matchAll(/"([a-z_]+)"/gu)].map((match) => match[1]));
  });
});

describe("scratch isolation", () => {
  it("creates scratch under the temp parent, not the working directory", async () => {
    const parent = await mkdtemp(join(tmpdir(), "harness-compare-parent-"));
    vi.stubEnv("TMPDIR", parent); vi.stubEnv("TMP", parent); vi.stubEnv("TEMP", parent);
    try {
      const dir = await temp();
      expect(dirname(dir)).toBe(parent);
      expect(basename(dir)).toMatch(/^\.harness-compare-test-PRIVATE-PATH-/u);
    } finally { vi.unstubAllEnvs(); await rm(parent, { recursive: true, force: true }); }
  });
});
