import { describe, expect, it } from "vitest";

import {
  boundSubagentActivity,
  describePeerQuestionForm,
  peerQuestionStateLabel,
  isProcessJobErrorCode,
  isProcessJobState,
  isProcessJobSubagentProgress,
  normalizeProcessJobSubagentUsage,
  isProcessJobSubagentRoute,
  parseProcessJobProjection,
  parseProcessJobProjections,
  processJobPublicError,
  type ProcessJobProjection,
} from "../process-jobs.js";

function projection(): Extract<ProcessJobProjection, { tool: "Exec" | "Bash" }> {
  return {
    schema: "mono-agent.process-job-projection.v1",
    jobId: "pj_01JTEST",
    tool: "Exec",
    state: "running",
    summary: "node worker.js [arguments redacted]",
    origin: {
      conversationId: "web:thread-1:bucket-2",
      channel: "web",
      runId: "run-1",
      historyBoundary: "run-1",
      bucket: "bucket-2",
    },
    timestamps: {
      admittedAt: "2026-08-14T10:00:00.000Z",
      queueDeadlineAt: "2026-08-14T10:05:00.000Z",
      startedAt: "2026-08-14T10:00:01.000Z",
      runtimeDeadlineAt: "2026-08-14T10:30:01.000Z",
      completedAt: null,
    },
    limits: {
      maxRuntimeMs: 1_800_000,
      maxOutputBytes: 1_048_576,
      previewChars: 2_000,
      chainDepth: 0,
    },
    output: {
      stdoutBytes: 12,
      stderrBytes: 0,
      truncated: false,
      preview: "working\n",
      stdoutRef: "artifacts/pj_01JTEST/stdout.log",
      stderrRef: null,
    },
    wake: {
      state: "pending",
      attempts: 0,
      deliveryKey: "process-job:pj_01JTEST",
      lastAttemptAt: null,
    },
    exitCode: null,
    signal: null,
    durationMs: null,
    cancelRequested: false,
    lastError: null,
  };
}

describe("process-job contracts", () => {
  it("parses the exact projection and a bounded list", () => {
    const value = projection();
    expect(parseProcessJobProjection(value)).toEqual(value);
    expect(parseProcessJobProjections([value])).toEqual([value]);
  });

  it("discriminates private subagent projections and bounds structured questions", () => {
    const internal = { ...projection(), kind: "internal", tool: "AgentManage", instanceId: "helper", childStillBusy: true,
      subagentQuestion: { question: "Which branch?", options: ["one", "two"] } };
    expect(parseProcessJobProjection(internal)).toEqual(internal);
    for (const invalid of [
      { ...internal, kind: undefined }, { ...internal, tool: "Exec" },
      { ...internal, childStillBusy: undefined }, { ...internal, instanceId: "../helper" },
      { ...internal, subagentQuestion: { question: "x".repeat(2001) } },
      { ...internal, subagentQuestion: { question: "q", options: ["same", "same"] } },
      { ...projection(), childStillBusy: false },
    ]) expect(() => parseProcessJobProjection(invalid)).toThrow(TypeError);
  });

  it("accepts only bounded final steer facts on detached subagent projections", () => {
    const base = projection();
    const child = { ...base, kind: "internal", tool: "Agent", instanceId: "helper", childStillBusy: false };
    const applied = { offerId: "11111111-1111-4111-8111-111111111111", settledAt: base.timestamps.admittedAt, status: "applied" };
    const missed = { ...applied, offerId: "22222222-2222-4222-8222-222222222222", status: "not_applied", reason: "closed" };
    const uncertain = { ...missed, offerId: "33333333-3333-4333-8333-333333333333", reason: "delivery_uncertain" };
    const steerSettlements = [applied, missed, uncertain];
    expect(parseProcessJobProjection({ ...child, steerSettlements })).toMatchObject({ steerSettlements });
    expect(parseProcessJobProjection(child)).toEqual(child);
    for (const invalid of [
      [applied, applied], [{ ...applied, text: "not projectable" }], [{ ...applied, offerId: "invalid" }],
      [{ ...applied, settledAt: "yesterday" }], [{ ...applied, status: "pending" }], [{ ...missed, reason: "unsupported" }],
      Array.from({ length: 101 }, (_, index) => ({ ...applied, offerId: `11111111-1111-4111-8111-${String(index).padStart(12, "0")}` })),
    ]) expect(() => parseProcessJobProjection({ ...child, steerSettlements: invalid })).toThrow(TypeError);
    expect(() => parseProcessJobProjection({ ...child, tool: "PeerAgent", steerSettlements })).toThrow(TypeError);
    expect(() => parseProcessJobProjection({ ...base, steerSettlements })).toThrow(TypeError);
  });

  it("parses a PeerAgent job without classifying it as a managed subagent", () => {
    const peer = { ...projection(), kind: "internal", tool: "PeerAgent", instanceId: "finance", childStillBusy: false };
    expect(parseProcessJobProjection(peer)).toEqual(peer);
    const peerQuestion = { state: "awaiting_answer", questionId: "11111111-1111-4111-8111-111111111111",
      peer: "finance", thread: "portfolio", message: "Proceed?", expiresAt: "2026-09-23T22:00:00.000Z",
      requestedSchema: { type: "object", properties: { question_1: { type: "string" } } } };
    expect(parseProcessJobProjection({ ...peer, peerQuestion })).toMatchObject({ peerQuestion });
    expect(() => parseProcessJobProjection({ ...peer, peerQuestion: { ...peerQuestion, message: "x".repeat(2_001) } })).toThrow(TypeError);
    expect(() => parseProcessJobProjection({ ...projection(), peerQuestion })).toThrow(TypeError);
    expect(() => parseProcessJobProjection({ ...peer, subagentQuestion: { question: "Owner approval?" } })).toThrow(TypeError);
    expect(() => parseProcessJobProjection({ ...peer, subagentProgress: {} })).toThrow(TypeError);
  });

  it("summarizes peer ACP form fields for display without trusting their shape", () => {
    expect(describePeerQuestionForm({ type: "object", required: ["question_1"], properties: {
      question_1: { type: "string", title: "Decision", description: "Proceed?", oneOf: [
        { const: "yes", title: "Yes" }, { const: "__custom__", title: "Other" }] },
      question_1_other: { type: "string", title: "Decision — Other response" },
      tags: { type: "array", items: { enum: ["a", "b"], enumNames: ["Alpha"] } },
      bad: "not-a-schema",
    } })).toEqual([
      { key: "question_1", label: "Decision", description: "Proceed?", options: ["Yes", "Other"], required: true, multiple: false, freeText: false },
      { key: "question_1_other", label: "Decision — Other response", options: [], required: false, multiple: false, freeText: true },
      { key: "tags", label: "tags", options: ["Alpha", "b"], required: false, multiple: true, freeText: false },
    ]);
    expect(describePeerQuestionForm({ type: "object" })).toEqual([]);
    // Arbitrary JSON enum values never throw and are never coerced into labels.
    expect(describePeerQuestionForm({ properties: { q: { enum: [{ toString: "bad" }, null, [1], 3, true, "ok"] } } }))
      .toEqual([{ key: "q", label: "q", options: ["3", "true", "ok"], required: false, multiple: false, freeText: false }]);
    expect(() => describePeerQuestionForm({ properties: { q: { oneOf: [{ const: { toString: "bad" } }, 7] }, r: null },
      required: [{ toString: "bad" }] })).not.toThrow();
    expect(describePeerQuestionForm("nope")).toEqual([]);
    expect(peerQuestionStateLabel("awaiting_answer")).toBe("Waiting for the agent's answer");
  });

  it("still parses a stored projection carrying the legacy AgentSend tool name", () => {
    // `AgentSend` was renamed to `AgentManage` with no alias. Jobs persisted
    // before the rename must keep loading; nothing emits the old name again.
    const legacy = { ...projection(), kind: "internal", tool: "AgentSend", instanceId: "helper", childStillBusy: false };
    expect(parseProcessJobProjection(legacy)).toEqual(legacy);
  });

  it("accepts the configured retention plus transient active-record boundary", () => {
    const value = projection();
    const atCap = Array.from({ length: 10_096 }, (_, index) => ({
      ...value,
      jobId: `pj_${String(index)}`,
    }));

    expect(parseProcessJobProjections(atCap)).toHaveLength(10_096);
    expect(() => parseProcessJobProjections([...atCap, value])).toThrow(TypeError);
  });

  it("accepts terminal unknown/suppressed receipts and depth 64, rejecting 65", () => {
    const value = projection();
    for (const state of ["unknown", "suppressed"] as const) {
      expect(parseProcessJobProjection({ ...value, limits: { ...value.limits, chainDepth: 64 },
        wake: { ...value.wake, state } }).wake.state).toBe(state);
    }
    expect(() => parseProcessJobProjection({ ...value, limits: { ...value.limits, chainDepth: 65 } })).toThrow(/limits/u);
  });

  it.each([
    ["top level", (value: any) => { value.extra = true; }],
    ["origin", (value: any) => { value.origin.replyTarget = "secret"; }],
    ["timestamps", (value: any) => { value.timestamps.clock = 1; }],
    ["limits", (value: any) => { value.limits.cap = 1; }],
    ["output", (value: any) => { value.output.path = "/tmp/secret"; }],
    ["wake", (value: any) => { value.wake.token = "secret"; }],
    ["error", (value: any) => { value.lastError = { code: "process_job_invalid", message: "bad", raw: "secret" }; }],
  ])("rejects unknown keys at %s", (_label, mutate) => {
    const value: any = structuredClone(projection());
    mutate(value);
    expect(() => parseProcessJobProjection(value)).toThrow(TypeError);
  });

  it("rejects unsafe artifact references and malformed clocks", () => {
    const unsafe: any = projection();
    unsafe.output.stdoutRef = "../outside";
    expect(() => parseProcessJobProjection(unsafe)).toThrow(/output/u);

    const clock: any = projection();
    clock.timestamps.admittedAt = "yesterday";
    expect(() => parseProcessJobProjection(clock)).toThrow(/timestamps/u);
  });

  it("applies compiled caps while treating previewChars as characters", () => {
    const unicode: any = projection();
    unicode.limits.previewChars = 8_000;
    unicode.output.preview = "😀".repeat(4_000);
    expect(parseProcessJobProjection(unicode).output.preview).toBe(unicode.output.preview);

    const tooLong = structuredClone(unicode);
    tooLong.output.preview += "x";
    expect(() => parseProcessJobProjection(tooLong)).toThrow(/output/u);

    const excessiveRuntime: any = projection();
    excessiveRuntime.limits.maxRuntimeMs = 86_400_001;
    expect(() => parseProcessJobProjection(excessiveRuntime)).toThrow(/limits/u);
  });

  it("keeps the v1 output shape while a running preview grows to its exact bound", () => {
    const running: any = projection();
    running.limits.previewChars = 8_000;
    running.output.preview = "x".repeat(8_000);
    expect(parseProcessJobProjection(running)).toEqual(running);

    const invented: any = structuredClone(running);
    invented.output.tail = "new wire field";
    expect(() => parseProcessJobProjection(invented)).toThrow(/output/u);
  });

  it("exports exact state and error-code guards", () => {
    expect(isProcessJobState("interrupted")).toBe(true);
    expect(isProcessJobState("active")).toBe(false);
    expect(isProcessJobErrorCode("background_unsupported_channel")).toBe(true);
    expect(isProcessJobErrorCode("unknown")).toBe(false);
  });

  it("maps every public error code to one stable generic message", () => {
    expect(processJobPublicError("process_job_store_error")).toEqual({
      code: "process_job_store_error",
      message: "Process-job storage failed.",
    });
    expect(processJobPublicError("process_job_spawn_failed")).toEqual({
      code: "process_job_spawn_failed",
      message: "The process job could not be launched.",
    });
    expect(processJobPublicError("process_job_cleanup_incomplete")).toEqual({
      code: "process_job_cleanup_incomplete",
      message: "Process-job cleanup could not be confirmed.",
    });
    const raw: any = projection();
    raw.lastError = {
      code: "process_job_store_error",
      message: "arbitrary-secret at /private/absolute/path",
    };
    expect(parseProcessJobProjection(raw).lastError)
      .toEqual(processJobPublicError("process_job_store_error"));
  });
});

it("requires internal identity in the public TypeScript discriminated union", () => {
  // @ts-expect-error Internal tools cannot omit their required identity.
  const missing: ProcessJobProjection = { ...projection(), tool: "Agent" };
  // @ts-expect-error External tools cannot carry internal identity.
  const external: ProcessJobProjection = { ...projection(), tool: "Exec", kind: "internal", instanceId: "helper", childStillBusy: false };
  expect(() => parseProcessJobProjection(missing)).toThrow(TypeError);
  expect(() => parseProcessJobProjection(external)).toThrow(TypeError);
  const internal: ProcessJobProjection = { ...projection(), tool: "Agent", kind: "internal", instanceId: "helper", childStillBusy: false };
  const id: string = internal.instanceId;
  expect(id).toBe("helper");
});


describe("internal subagent progress projection", () => {
  const progress = { revision: 2, profile: "helper", toolCalls: 1, failedCalls: 0, costUsd: 0.0123,
    recent: [{ id: "call", toolName: "Read", status: "complete", argsSummary: "src/file.ts", executionMs: 12 }],
    route: { requested: { model: "anthropic:claude-sonnet-4.5", effort: "high" } },
    answerHead: "Report", answerTruncated: false };
  const internal = () => ({ ...projection(), kind: "internal", tool: "Agent", instanceId: "helper", childStillBusy: false });
  it("allows only bounded completed Antigravity result previews, preserving transfer filtering", () => {
    const external = { ...progress, runner: "antigravity-cli" };
    const call = { ...progress.recent[0], resultPreview: "orbit" };
    const job = (recent: unknown[]) => ({ ...internal(), subagentProgress: { ...external, recent } });
    expect(parseProcessJobProjection(job([call]))).toEqual(job([call]));
    // Transcript-only evidence must not enter the job wire format.
    expect(() => parseProcessJobProjection(job([{ ...progress.recent[0], toolName: "Edit", diffExcerpt: "- old\n+ new" }]))).toThrow();
    expect(isProcessJobSubagentProgress({ ...progress, recent: [call] })).toBe(false);
    expect(() => parseProcessJobProjection({ ...job([call]), origin: { ...projection().origin, channel: "tui", conversationId: "tui:other" } })).toThrow();
    for (const resultPreview of [undefined, null, " ", 1, {}, "🌄".repeat(129)]) {
      expect(() => parseProcessJobProjection(job([{ ...call, resultPreview }]))).toThrow();
    }
    for (const status of ["running", "failed"]) expect(() => parseProcessJobProjection(job([{ ...call, status }]))).toThrow();
    expect(JSON.stringify(parseProcessJobProjection(job([{ ...call,
      resultPreview: "BEGIN HANDOFF unverified parent summary never-transfer" }])))).not.toContain("never-transfer");
  });

  it("round trips new progress and still accepts legacy internal jobs and progress", () => {
    expect(parseProcessJobProjection(internal())).toEqual(internal());
    const value = { ...internal(), subagentProgress: progress };
    expect(parseProcessJobProjection(value)).toEqual(value);
    const { route: _route, costUsd: _costUsd, ...legacyProgress } = progress;
    expect(isProcessJobSubagentProgress(legacyProgress)).toBe(true);
    const parsedLegacy = parseProcessJobProjection({ ...internal(), subagentProgress: legacyProgress });
    expect(parsedLegacy.kind === "internal" ? parsedLegacy.subagentProgress : undefined).toEqual(legacyProgress);
    expect(() => parseProcessJobProjection({ ...projection(), subagentProgress: progress })).toThrow();
  });

  it("accepts a reported token sample without allowing unknown or malformed fields", () => {
    const usage = { input: 12, output: 3, cacheRead: 4, cacheWrite: 1 };
    const withTokens = { ...progress, usage };
    expect(isProcessJobSubagentProgress(withTokens)).toBe(true);
    expect(normalizeProcessJobSubagentUsage(usage)).toEqual(usage);
    expect(normalizeProcessJobSubagentUsage({ ...usage, input: 0 })).toEqual({ ...usage, input: 0 });
    expect(parseProcessJobProjection({ ...internal(), subagentProgress: withTokens })).toEqual({ ...internal(), subagentProgress: withTokens });
    for (const invalid of [{ ...withTokens, privateText: "redacted" },
      { ...withTokens, usage: { ...usage, output: -1 } },
      { ...withTokens, usage: { ...usage, input: 0.5 } },
      { ...withTokens, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
      { ...withTokens, usage: { ...usage, extra: 1 } }]) {
      if (!("privateText" in invalid)) expect(normalizeProcessJobSubagentUsage(invalid.usage)).toBeUndefined();
      expect(isProcessJobSubagentProgress(invalid)).toBe(false);
      expect(() => parseProcessJobProjection({ ...internal(), subagentProgress: invalid })).toThrow(TypeError);
    }
  });

  it("accepts a bounded optional command directory and rejects malformed locations", () => {
    const withDirectory = { ...progress, recent: [{ ...progress.recent[0], workdir: "~/worktrees/project" }] };
    expect(parseProcessJobProjection({ ...internal(), subagentProgress: withDirectory }))
      .toEqual({ ...internal(), subagentProgress: withDirectory });
    for (const workdir of ["😀".repeat(65), 17, null]) {
      expect(isProcessJobSubagentProgress({ ...withDirectory, recent: [{ ...withDirectory.recent[0], workdir }] })).toBe(false);
    }
  });

  it("accepts absent and non-negative bounded cost while rejecting malformed prices", () => {
    const { costUsd: _costUsd, ...withoutCost } = progress;
    expect(isProcessJobSubagentProgress(withoutCost)).toBe(true);
    expect(isProcessJobSubagentProgress({ ...withoutCost, costUsd: 0 })).toBe(true);
    expect(isProcessJobSubagentProgress({ ...withoutCost, costUsd: null, knownCostUsd: 2 })).toBe(true);
    for (const knownCostUsd of [-1, Number.NaN, Number.POSITIVE_INFINITY, "2", null]) {
      expect(isProcessJobSubagentProgress({ ...withoutCost, costUsd: null, knownCostUsd })).toBe(false);
    }
    expect(isProcessJobSubagentProgress({ ...withoutCost, costUsd: 1, knownCostUsd: 2 })).toBe(false);
    for (const costUsd of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "0.01"]) {
      expect(isProcessJobSubagentProgress({ ...withoutCost, costUsd })).toBe(false);
      expect(() => parseProcessJobProjection({ ...internal(), subagentProgress: { ...withoutCost, costUsd } })).toThrow(TypeError);
    }
  });

  it.each([
    { recent: Array.from({ length: 51 }, (_, i) => ({ id: String(i), toolName: "Read", status: "running" })), toolCalls: 51 },
    { answerHead: "😀".repeat(2_001) }, { profile: "😀".repeat(33) }, { failedCalls: 2 },
    { prompt: "not allowed" }, { revision: -1 },
    { recent: [{ id: "c", toolName: "Read", status: "unknown" }] },
    { recent: [{ id: "c", toolName: "Read", status: "complete", result: "private" }] },
    { recent: [{ id: "c", toolName: "Read", status: "running", argsSummary: "😀".repeat(65) }] },
  ])("rejects malformed or overlarge progress %j", (patch) => {
    expect(() => parseProcessJobProjection({ ...internal(), subagentProgress: { ...progress, ...patch } })).toThrow();
  });

  it.each([
    { requested: { model: "anthropic:claude-sonnet-4.5", effort: "high" } },
    { requested: {}, executed: { model: "openai-codex:gpt-5.6-sol", effectiveEffort: "xhigh" } },
    { requested: { model: "anthropic:claude-sonnet-4.5" }, executed: { model: "openai-codex:gpt-5.6-sol", effort: "high" }, disposition: "fallback" },
  ])("accepts bounded subagent route identifiers %#", (route) => {
    expect(isProcessJobSubagentRoute(route)).toBe(true);
  });

  it.each([
    {},
    { requested: {} },
    { requested: { model: "valid:model" }, extra: true },
    { requested: { model: "valid:model", extra: true } },
    { requested: { model: "Bearer abc" } },
    { requested: { model: `m${"x".repeat(256)}` } },
    { requested: { effort: `e${"x".repeat(64)}` } },
    { requested: { model: "valid:model" }, disposition: "ran" },
    { requested: { model: "valid:model" }, executed: "not-an-object" },
  ])("rejects malformed subagent routes %#", (route) => {
    expect(isProcessJobSubagentRoute(route)).toBe(false);
  });

  it.each([
    ["array", ["fallback"]],
    ["object", { toString: null }],
    ["number", 1],
    ["null", null],
  ])("rejects a non-string %s disposition without throwing", (_case, disposition) => {
    const route = { requested: { model: "valid:model" }, disposition };
    expect(() => isProcessJobSubagentRoute(route)).not.toThrow();
    expect(isProcessJobSubagentRoute(route)).toBe(false);
    expect(isProcessJobSubagentProgress({ ...progress, route })).toBe(false);
    expect(() => parseProcessJobProjection({ ...internal(), subagentProgress: { ...progress, route } })).toThrow(TypeError);
  });
});

it("validates optional role-turn projection evidence independently of labels and keeps it consistent with the runner", () => {
  const progress = { revision: 1, profile: "reviewer", label: "other · fresh session", toolCalls: 0, failedCalls: 0, recent: [] };
  const turn = { alias: "local", source: "native", fresh: true };
  expect(isProcessJobSubagentProgress({ ...progress, roleTurn: turn })).toBe(true);
  expect(isProcessJobSubagentProgress({ ...progress, runner: "antigravity-cli", roleTurn: { ...turn, source: "antigravity-cli" } })).toBe(true);
  for (const roleTurn of [null, "local · fresh session", {}, { ...turn, fresh: 1 }, { ...turn, alias: "x".repeat(41) },
    { ...turn, source: "antigravity-cli" }, { ...turn, extra: true }, { ...turn, alias: "bad name" }]) {
    expect(isProcessJobSubagentProgress({ ...progress, roleTurn })).toBe(false);
    expect(() => parseProcessJobProjection({ ...projection(), kind: "internal", tool: "Agent", instanceId: "helper", childStillBusy: false, subagentProgress: { ...progress, roleTurn } })).toThrow();
  }
});

it("withholds retained job previews without changing job identity or other from values", () => {
  const stamp = "be".repeat(32);
  const report = `switchStamp: ${stamp}\nReport text: {"from":"Lisbon"}`;
  const progress = { revision: 1, profile: "helper", label: JSON.stringify({ switchStamp: stamp }), answerHead: report,
    toolCalls: 1, failedCalls: 0, recent: [{ id: "c1", toolName: "Read", status: "complete", argsSummary: `switchStamp: ${stamp.slice(0, 12)}` }] };
  const job = { ...projection(), kind: "internal", tool: "AgentManage", instanceId: "helper", childStillBusy: false, subagentProgress: progress,
    summary: "Summary", output: { ...projection().output, preview: JSON.stringify({ handoff: { from: stamp, decisions: ["private note"] } }) } };
  const safe = parseProcessJobProjection(job);
  expect(JSON.stringify(safe)).not.toMatch(/bebebebe|switchStamp|private note/u);
  expect(safe).toMatchObject({ jobId: job.jobId, subagentProgress: { answerHead: 'Report text: {"from":"Lisbon"}' } });
  expect(parseProcessJobProjection(safe)).toEqual(safe);
  expect(job.subagentProgress.answerHead).toContain(stamp);
});

it("keeps opt-in activity out of v1, list, peer and non-web projections", () => {
  const options = { subagentActivity: true };
  const child = { ...projection(), kind: "internal", instanceId: "helper", tool: "Agent", childStillBusy: true };
  const thought = { id: "t1", revision: 1, status: "running", afterTools: 2, text: "Inspecting" };
  const step = { id: "s", toolName: "Edit", status: "complete", argsSummary: "λ".repeat(512), resultPreview: "ok", diffExcerpt: "+ text" };
  const progress = { revision: 3, profile: "helper", toolCalls: 2, failedCalls: 0, recent: [step], thoughts: [thought] };
  const job = { ...child, subagentProgress: progress };
  expect(parseProcessJobProjection(child, options)).toEqual(child);
  expect(parseProcessJobProjection(job, options)).toEqual(job);
  const { diffExcerpt, resultPreview, ...input } = step;
  for (const row of [{ ...input, status: "running", workdir: "lib" }, { ...input, status: "failed", resultPreview: "Not found" }]) {
    const candidate = { ...job, subagentProgress: { ...progress, recent: [row] } };
    expect(parseProcessJobProjection(candidate, options)).toEqual(candidate);
    expect(() => parseProcessJobProjection(candidate)).toThrow();
  }
  expect(() => parseProcessJobProjection({ ...job, subagentProgress: { ...progress, recent: [{ ...input, status: "running", resultPreview }] } }, options)).toThrow();
  expect(() => parseProcessJobProjection(job)).toThrow();
  expect(() => parseProcessJobProjections([job])).toThrow();
  for (const bad of [{ ...job, tool: "PeerAgent" }, { ...job, origin: { ...child.origin, channel: "slack" } },
    ...[{ status: "failed" }, { toolName: "Read" }, { resultPreview: "λ".repeat(1001) }].map((fields) =>
      ({ ...job, subagentProgress: { ...progress, recent: [{ ...step, ...fields }] } })),
    ...[[thought, thought], [{ ...thought, afterTools: 0 }], [{ ...thought, revision: 0 }], [{ ...thought, extra: true }]].map((thoughts) =>
      ({ ...job, subagentProgress: { ...progress, thoughts } }))]) expect(() => parseProcessJobProjection(bad, options)).toThrow();
});

it("evicts oldest serialized detail, never rows or the latest snapshot", () => {
  const progress = boundSubagentActivity({ profile: "helper", revision: 51, toolCalls: 50, failedCalls: 0,
    recent: Array.from({ length: 50 }, (_, index) => ({ id: String(index), toolName: "Read", status: "complete", resultPreview: '\u0003'.repeat(2000) })),
    thoughts: Array.from({ length: 50 }, (_, index) => ({ id: `t${index}`, status: "complete", afterTools: index + 1, text: '"'.repeat(8000), revision: 1 })) });
  expect(Buffer.byteLength(JSON.stringify(progress))).toBeLessThan(128 * 1024);
  expect(progress.recent).toHaveLength(50);
  expect(progress.recent[0]?.resultPreview).toBeUndefined();
  expect(progress.recent.at(-1)?.resultPreview).toBeTruthy();
  expect(progress.thoughtsTruncated).toBe(true);
  expect(progress.thoughts?.at(-1)?.id).toBe("t49");
});
