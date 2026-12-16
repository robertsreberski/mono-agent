import { createHash } from "node:crypto";
import dns from "node:dns";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AgentResponseCancelledError,
  CodedError,
  MAX_AGENT_REPLY_PARTS,
  MAX_CRON_OPERATOR_SUMMARY_REPLY_PART_OUTCOMES,
  isChannelUserCancelReason,
  parseCronOperatorJob,
  parseCronOperatorOverview,
  parseCronOperatorRunDetail,
  parseCronOperatorRunPage,
  parseAgentStreamFrame,
  serializeAgentStreamFrame,
  type AgentMessageStream,
  type AgentLiveInputRequest,
  type AgentLiveInputSettlement,
  type AgentRequestBase,
  type AgentResponder,
  type AgentResponse,
  type AgentStreamWireFrame,
  type ChannelAskSubmission,
  type ChannelInteractionHub,
  MAX_INFO_BODY_BYTES,
} from "@mono-agent/contracts";

import {
  CronOperatorError,
  MAX_CRON_OPERATOR_RESPONSE_BYTES,
  MAX_CRON_OPERATOR_RUN_PAGE,
  MAX_FRAME_BYTES,
  startTuiAdapter,
  type CronOperatorService,
  type TuiAdapterStartResult,
} from "../index.js";

let running: TuiAdapterStartResult | undefined;

afterEach(async () => {
  await running?.stop();
  running = undefined;
});

function scriptedResponder(
  script: (request: AgentRequestBase, stream: AgentMessageStream) => Promise<AgentResponse>,
  cancel?: (conversationId: string, reason?: unknown) => void,
): AgentResponder {
  return { respond: script, ...(cancel === undefined ? {} : { cancel }) };
}

async function readFrames(response: globalThis.Response): Promise<AgentStreamWireFrame[]> {
  const text = await response.text();
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map(parseAgentStreamFrame);
}

async function postTurn(
  baseUrl: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<globalThis.Response> {
  return fetch(`${baseUrl}/v1/turns`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

describe("startTuiAdapter", () => {
  it.each([false, true])("stamps a %s key loopback turn as human regardless of body metadata", async (withKey) => {
    let observed: AgentRequestBase | undefined;
    running = await startTuiAdapter({
      ...(withKey ? { apiKey: "test-owner" } : {}),
      responder: scriptedResponder(async (request) => { observed = request; return { text: "ok" }; }),
    });
    const response = await postTurn(running.baseUrl, {
      conversationId: "web:one", text: "hello", client: "web", captureSpeakerKind: "trigger",
      metadata: { source: "web", captureSpeakerKind: "trigger" },
    }, withKey ? { authorization: "Bearer test-owner" } : {});
    expect(response.status).toBe(200);
    await readFrames(response);
    expect(observed?.captureSpeakerKind).toBe("human-turn");
  });

  it("advertises keyless manual compaction without returning the summary", async () => {
    const compactConversation = vi.fn(async () => ({ status: "succeeded" as const, trigger: "manual" as const,
      operationId: "c-1", tokensBefore: 1500, tokensAfter: 600, summary: "PRIVATE SUMMARY" }));
    running = await startTuiAdapter({
      apiKey: "test-owner", responder: { respond: async () => ({ text: "unused" }), compactConversation },
    });
    const headers = { authorization: "Bearer test-owner", "content-type": "application/json" };
    const path = `${running.baseUrl}/v1/conversations/web%3Aone/compact`;
    expect(((await (await fetch(running.infoUrl, { headers })).json()) as { capabilities: { manualCompaction?: unknown } }).capabilities.manualCompaction).toEqual({ version: 1, progress: 1 });
    expect((await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(200);
    expect((await fetch(path, { method: "POST", headers, body: '{"unexpected":true}' })).status).toBe(400);
    const response = await fetch(path, { method: "POST", headers, body: "{}" });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toMatchObject({ status: "succeeded", tokensBefore: 1500, tokensAfter: 600 });
    expect(compactConversation).toHaveBeenCalledTimes(2);
    expect(compactConversation).toHaveBeenLastCalledWith("web:one", undefined, expect.any(AbortSignal));
    const withModel = await fetch(path, { method: "POST", headers, body: '{"model":"anthropic:claude-opus-4-8"}' });
    expect(withModel.status).toBe(200);
    expect(compactConversation).toHaveBeenLastCalledWith("web:one", { model: "anthropic:claude-opus-4-8" }, expect.any(AbortSignal));
    expect((await fetch(path, { method: "POST", headers, body: '{"model":42}' })).status).toBe(400);
    expect((await fetch(path, { method: "POST", headers, body: '{"model":"a:b","extra":1}' })).status).toBe(400);
    expect(JSON.stringify(await (await fetch(path, { method: "POST", headers, body: "{}" })).json())).not.toContain("PRIVATE SUMMARY");
    for (const context1M of [true, false]) {
      const selected = await fetch(path, { method: "POST", headers, body: JSON.stringify({ context1M }) });
      expect(selected.status).toBe(200);
      expect(compactConversation).toHaveBeenLastCalledWith("web:one", { context1M }, expect.any(AbortSignal));
    }

  });

  it("preserves settled failed manual billing without summary prose", async () => {
    const accounting = { version: 2 as const, usageIncluded: false as const, requests: [{ requestId: "fictional:1", model: "faux:summary", status: "rejected" as const,
      input: 100, output: 20, cacheRead: 0, cacheWrite: 0, costUsd: 1.25 }] };
    running = await startTuiAdapter({ apiKey: "test-owner", responder: { respond: async () => ({ text: "unused" }),
      compactConversation: async () => ({ status: "failed", trigger: "manual", operationId: "fictional", accounting }) } });
    const path = new URL("./conversations/fictional/compact", running.infoUrl).toString();
    const response = await fetch(path, { method: "POST", headers: { authorization: "Bearer test-owner", "content-type": "application/json" }, body: "{}" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "failed", accounting });
  });

  it.each(["provider_overloaded", "PRIVATE PROVIDER TEXT"])("allow-lists diagnostics from even an untrusted responder: %s", async (reason) => {
    running = await startTuiAdapter({ responder: { respond: async () => ({ text: "unused" }),
      compactConversation: async () => ({ status: "failed", trigger: "manual", operationId: "fictional",
        reason: reason as "provider_overloaded", httpStatus: 529, detail: "PRIVATE PROVIDER TEXT" }) } });
    const response = await fetch(`${running.baseUrl}/v1/conversations/fictional/compact`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    const body = await response.json();
    expect(body).toMatchObject({ status: "failed", reason: reason === "provider_overloaded" ? reason : "provider_error", httpStatus: 529 });
    expect(JSON.stringify(body)).not.toContain("PRIVATE PROVIDER TEXT");
  });

  it("aborts the responder when the compaction HTTP client disconnects", async () => {
    let observed!: AbortSignal;
    let started!: () => void;
    const admitted = new Promise<void>((resolve) => { started = resolve; });
    running = await startTuiAdapter({ apiKey: "test-owner", responder: {
      respond: async () => ({ text: "unused" }),
      compactConversation: async (_id, _options, signal) => {
        observed = signal!;
        started();
        await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
        throw new Error("cancelled");
      },
    } });
    const controller = new AbortController();
    const pending = fetch(`${running.baseUrl}/v1/conversations/web%3Aone/compact`, {
      method: "POST", headers: { authorization: "Bearer test-owner", "content-type": "application/json" },
      body: "{}", signal: controller.signal,
    });
    await admitted;
    expect(observed.aborted).toBe(false);
    controller.abort();
    await expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(observed.aborted).toBe(true));
  });

  it("rejects absent compaction and bounds a busy result", async () => {
    running = await startTuiAdapter({ responder: { respond: async () => ({ text: "unused" }) } });
    const path = `${running.baseUrl}/v1/conversations/web%3Aone/compact`;
    expect(((await (await fetch(running.infoUrl)).json()) as { capabilities: { manualCompaction?: unknown } }).capabilities.manualCompaction).toBeUndefined();
    const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(response.status).toBe(501);
    expect(response.headers.get("cache-control")).toContain("no-store");
    await running.stop();
    running = await startTuiAdapter({ responder: { respond: async () => ({ text: "unused" }),
      compactConversation: async () => { throw Object.assign(new Error("PRIVATE PROVIDER ERROR"), { failureKind: "compaction_busy" }); } } });
    const busy = await fetch(`${running.baseUrl}/v1/conversations/web%3Aone/compact`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    });
    expect(busy.status).toBe(409);
    expect(JSON.stringify(await busy.json())).not.toContain("PRIVATE PROVIDER ERROR");
    for (const [failureKind, status, code] of [
      ["compaction_unsupported", 501, "compaction_unsupported"],
      ["compaction_failed", 500, "compaction_failed"],
      [undefined, 500, "compaction_failed"],
    ] as const) {
      await running.stop();
      const logged: unknown[] = [];
      const warnings: unknown[] = [];
      running = await startTuiAdapter({ logger: {
        error: (...args: unknown[]) => { logged.push(args); },
        warn: (...args: unknown[]) => { warnings.push(args); },
      },
        responder: { respond: async () => ({ text: "unused" }),
        compactConversation: async () => { throw Object.assign(new Error("PRIVATE PROVIDER ERROR"), { failureKind }); } } });
      const failed = await fetch(`${running.baseUrl}/v1/conversations/web%3Aone/compact`, {
        method: "POST", headers: { "content-type": "application/json" }, body: "{}",
      });
      expect(failed.status).toBe(status);
      expect(failed.headers.get("cache-control")).toContain("no-store");
      const body = JSON.stringify(await failed.json());
      expect(body).toContain(code);
      expect(body).not.toContain("PRIVATE");
      // Unexpected provider prose must not enter responses OR host logs.
      expect(logged).toHaveLength(status === 500 ? 1 : 0);
      expect(JSON.stringify(logged)).not.toContain("PRIVATE");
      expect(warnings).toHaveLength(status === 501 ? 1 : 0);
      if (status === 501) expect(warnings).toEqual([
        ["TUI manual compaction unsupported.", { reason: "unknown" }],
      ]);
    }
  });

  it("logs a trusted unsupported reason without exposing it in the response", async () => {
    const reason = "The history store cannot report the session model binding.";
    const warn = vi.fn();
    running = await startTuiAdapter({ logger: { warn }, responder: {
      respond: async () => ({ text: "unused" }),
      compactConversation: async () => { throw Object.assign(new Error(reason), { failureKind: "compaction_unsupported" }); },
    } });
    const response = await fetch(`${running.baseUrl}/v1/conversations/web%3Aone/compact`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    });
    expect(response.status).toBe(501);
    expect(JSON.stringify(await response.json())).not.toContain(reason);
    expect(warn).toHaveBeenCalledWith("TUI manual compaction unsupported.", { reason });
  });
  it("accepts an allowlisted ACP tool environment as host-only request state", async () => {
    let seen: AgentRequestBase | undefined;
    running = await startTuiAdapter({
      responder: scriptedResponder(async (request) => {
        seen = request;
        return { text: "ok" };
      }),
      requestToolEnvironment: {
        allowedKeys: ["MULTICA_TOKEN", "MULTICA_TASK_ID"],
        allowPathPrepend: true,
      },
    });

    await expect((await fetch(running.infoUrl)).json()).resolves.toMatchObject({
      capabilities: { toolEnvironment: true },
    });
    const response = await postTurn(running.baseUrl, {
      conversationId: "acp:fixture:session",
      text: "work",
      client: "acp",
      toolEnvironment: {
        schema: 1,
        values: { MULTICA_TOKEN: "secret", MULTICA_TASK_ID: "task-1" },
        pathPrepend: ["/opt/multica/bin"],
      },
    });
    expect(response.status).toBe(200);
    await readFrames(response);
    expect(seen?.toolEnvironment).toEqual({
      schema: 1,
      values: { MULTICA_TOKEN: "secret", MULTICA_TASK_ID: "task-1" },
      pathPrepend: ["/opt/multica/bin"],
    });
    expect(seen?.metadata).toMatchObject({ source: "acp", acpRequestId: expect.any(String) });
    expect(JSON.stringify(seen?.metadata)).not.toContain("secret");
  });

  it("rejects request environments outside the ACP loopback allowlist boundary", async () => {
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({ text: "ok" })),
      requestToolEnvironment: { allowedKeys: ["MULTICA_TOKEN"], allowPathPrepend: false },
    });

    for (const body of [
      { conversationId: "web:one", text: "work", client: "web", toolEnvironment: { schema: 1, values: {} } },
      { conversationId: "acp:one", text: "work", client: "acp", toolEnvironment: { schema: 1, values: { HOME: "/tmp" } } },
      { conversationId: "acp:one", text: "work", client: "acp", toolEnvironment: { schema: 1, values: {}, pathPrepend: ["/tmp"] } },
    ]) {
      expect((await postTurn(running.baseUrl, body)).status).toBe(400);
    }
  });

  it("serves /v1/info with schema and identity", async () => {
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({ text: "ok" })),
      info: { label: "test-agent", model: "claude-fable-5" },
    });

    const info = await (await fetch(running.infoUrl)).json();
    const legacy = await fetch(`${new URL(running.baseUrl).origin}/tui/v1/info`);

    expect(running.baseUrl).toMatch(/\/gui$/u);
    expect(legacy.status).toBe(404);
    expect(info).toEqual({
      schema: 1,
      pid: process.pid,
      capabilities: { attachments: true, restart: { supported: false, reason: "Agent is not a supervised worker." } },
      label: "test-agent",
      model: "claude-fable-5",
    });
  });

  it("passes through a bounded skill registry without exposing it when absent", async () => {
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({ text: "ok" })),
      info: {
        skills: {
          status: "ready",
          items: [{
            name: "research",
            description: "Find sources.",
            availability: "on-demand",
            reference: "$research",
          }],
          total: 1,
        },
      },
    });

    await expect((await fetch(running.infoUrl)).json()).resolves.toMatchObject({
      skills: {
        status: "ready",
        items: [{ name: "research", reference: "$research" }],
        total: 1,
      },
    });
    await running.stop();

    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({ text: "ok" })),
    });
    const legacy = await (await fetch(running.infoUrl)).json() as Record<string, unknown>;
    expect("skills" in legacy).toBe(false);
  });

  it("advertises and serves structured AskUser state through the operator boundary", async () => {
    const snapshot = {
      interactionId: "ask-test",
      questions: [{
        id: "q0",
        header: "Delivery",
        question: "Send the draft?",
        options: [
          { id: "q0o0", label: "Send", description: "Send it now." },
          { id: "q0o1", label: "Skip", description: "Leave it unsent." },
        ],
        multiSelect: false,
      }],
      answers: [],
      activeQuestionIndex: 0,
      status: "pending" as const,
      createdAt: "2026-07-21T09:00:00.000Z",
      expiresAt: "2026-07-21T09:10:00.000Z",
    };
    let submission: ChannelAskSubmission | undefined;
    const interaction: ChannelInteractionHub = {
      registerSink: () => undefined,
      getPendingAsk: (conversationId) => conversationId === "web:thread/one" ? snapshot : undefined,
      getAsk: (interactionId) => interactionId === snapshot.interactionId ? snapshot : undefined,
      submitAskAnswers: (input) => {
        submission = input;
        return { accepted: true, snapshot: { ...snapshot, status: "answered" } };
      },
      cancelAsks: () => undefined,
    };
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({ text: "ok" })),
      interaction,
    });

    await expect((await fetch(running.infoUrl)).json()).resolves.toMatchObject({
      capabilities: { attachments: true, restart: { supported: false, reason: "Agent is not a supervised worker." }, askUser: true, askById: true },
    });
    const route = `${running.baseUrl}/v1/conversations/${encodeURIComponent("web:thread/one")}/ask`;
    await expect((await fetch(route)).json()).resolves.toEqual({ ask: snapshot });
    const response = await fetch(route, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        interactionId: "ask-test",
        answers: [{ questionId: "q0", selectedOptionIds: ["q0o0"] }],
      }),
    });
    await expect(response.json()).resolves.toMatchObject({ accepted: true, snapshot: { status: "answered" } });
    await expect((await fetch(`${running.baseUrl}/v1/interactions/ask-test`)).json()).resolves.toEqual({ ask: snapshot });
    await expect((await fetch(`${running.baseUrl}/v1/interactions/missing`)).json()).resolves.toEqual({ ask: null });
    expect(submission).toEqual({
      conversationId: "web:thread/one",
      interactionId: "ask-test",
      answers: [{ questionId: "q0", selectedOptionIds: ["q0o0"] }],
    });
  });

  it("keeps exact AskUser lookup optional for third-party interaction hubs", async () => {
    const interaction: ChannelInteractionHub = {
      registerSink: () => undefined,
      getPendingAsk: () => undefined,
      submitAskAnswers: () => ({ accepted: false, code: "stale" }),
      cancelAsks: () => undefined,
    };
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({ text: "ok" })),
      interaction,
    });

    const info = await (await fetch(running.infoUrl)).json() as { capabilities: Record<string, unknown> };
    expect(info.capabilities).toMatchObject({ askUser: true });
    expect(info.capabilities).not.toHaveProperty("askById");
    expect((await fetch(`${running.baseUrl}/v1/interactions/ask-test`)).status).toBe(501);
  });

  it("serves capability-gated cron reads and keyless confirmed mutations without changing schema", async () => {
    let actionsEnabled = false;
    let degradedReason: string | undefined;
    const calls: unknown[] = [];
    const replyPartOutcomes = [{
      partIndex: 0,
      partType: "attachment" as const,
      status: "failed" as const,
      code: "unsupported_destination" as const,
      message: "Attachment reply parts are unsupported on this destination.",
    }];
    const cron: CronOperatorService = {
      overview: () => ({
        generatedAt: "2026-08-14T10:00:00.000Z",
        actionsEnabled,
        ...(degradedReason === undefined ? {} : { degradedReason }),
        jobs: [{
          jobId: "daily:brief",
          expression: "*/5 * * * *",
          timezone: "Europe/Amsterdam",
          conversationId: "cron:daily:brief",
          configured: true,
          declaredEnabled: true,
          effectiveEnabled: true,
          health: "unknown",
        }],
      }),
      runs: (input) => {
        calls.push(input);
        return { runs: [], nextCursor: "older" };
      },
      run: ({ jobId, runId }) => ({
        projection: "detail",
        runId,
        jobId,
        scheduledAt: "2026-08-14T10:00:00.000Z",
        orderedAt: "2026-08-14T10:00:00.000Z",
        sequence: 1,
        trigger: "manual",
        status: "succeeded",
        text: "  operator text\n",
        replyPartOutcomes,
        eventCount: 0,
        events: [],
        eventsIncluded: 0,
      }),
      configView: () => ({
        id: "cron",
        label: "Cron",
        status: "active",
        fields: [{ id: "jobs", label: "Jobs", value: "set", source: "json" }],
      }),
      runNow: (jobId, input) => {
        calls.push({ jobId, input });
        return input.confirmationToken === undefined
          ? {
              kind: "confirmation_required",
              confirmation: {
                token: "confirm-run",
                expiresAt: "2026-08-14T10:05:00.000Z",
                message: "Run now? Scheduled overlap may be skipped.",
              },
            }
          : {
              kind: "completed",
              replayed: false,
              value: {
                run: {
                  projection: "summary",
                  runId: "cron:daily%3Abrief:2026-08-14T10:00:00.000Z:m1",
                  jobId,
                  scheduledAt: "2026-08-14T10:00:00.000Z",
                  orderedAt: "2026-08-14T10:00:00.000Z",
                  sequence: 1,
                  trigger: "manual",
                  status: "admitted",
                  eventCount: 0,
                },
              },
            };
      },
      setEffectiveEnabled: (jobId, enabled, input) => {
        calls.push({ jobId, enabled, input });
        return {
          kind: "completed",
          replayed: false,
          value: {
            job: {
              jobId,
              conversationId: `cron:${jobId}`,
              configured: true,
              declaredEnabled: true,
              effectiveEnabled: enabled,
              health: enabled ? "unknown" : "disabled",
            },
          },
        };
      },
    };
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({ text: "ok" })),
      cron,
    });
    const headers = { authorization: "Bearer fixture-secret" };

    await expect((await fetch(running.infoUrl, { headers })).json()).resolves.toMatchObject({
      schema: 1,
      capabilities: { cron: { status: "ready", read: true, actions: false } },
    });
    actionsEnabled = true;
    await expect((await fetch(running.infoUrl, { headers })).json()).resolves.toMatchObject({
      schema: 1,
      capabilities: { cron: { status: "ready", read: true, actions: true } },
    });
    degradedReason = "Cron control store lease is held by another process.";
    await expect((await fetch(running.infoUrl, { headers })).json()).resolves.toMatchObject({
      schema: 1,
      capabilities: { cron: { status: "degraded", read: true, actions: false } },
    });
    degradedReason = undefined;
    await expect((await fetch(`${running.baseUrl}/v1/cron`, { headers })).json()).resolves.toMatchObject({
      jobs: [{ jobId: "daily:brief" }],
    });
    await expect((await fetch(
      `${running.baseUrl}/v1/cron/jobs/${encodeURIComponent("daily:brief")}/runs?limit=5&before=cursor`,
      { headers },
    )).json()).resolves.toEqual({ runs: [], nextCursor: "older" });
    await expect((await fetch(
      `${running.baseUrl}/v1/cron/jobs/${encodeURIComponent("daily:brief")}/runs/${encodeURIComponent("run-one")}`,
      { headers },
    )).json()).resolves.toMatchObject({
      run: { status: "succeeded", text: "  operator text\n", replyPartOutcomes },
    });
    await expect((await fetch(`${running.baseUrl}/v1/cron/config-view`, { headers })).json()).resolves.toMatchObject({
      configView: { fields: [{ value: "set" }] },
    });
    expect((await fetch(`${running.baseUrl}/v1/cron/jobs/daily%3Abrief/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ idempotencyKey: "manual-one" }),
    })).status).toBe(428);
    const confirmation = await fetch(`${running.baseUrl}/v1/cron/jobs/daily%3Abrief/run`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ idempotencyKey: "manual-one" }),
    });
    expect(confirmation.status).toBe(428);
    await expect(confirmation.json()).resolves.toMatchObject({
      kind: "confirmation_required",
      confirmation: { token: "confirm-run" },
    });
    const completed = await fetch(`${running.baseUrl}/v1/cron/jobs/daily%3Abrief/run`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ idempotencyKey: "manual-one", confirmationToken: "confirm-run" }),
    });
    expect(completed.status).toBe(200);
    await expect(completed.json()).resolves.toMatchObject({ kind: "completed", value: { run: { jobId: "daily:brief" } } });
    expect(calls).toContainEqual({ jobId: "daily:brief", limit: 5, before: "cursor" });
  });

  it("serializes adversarial overview, 100-run pages, older pages, and detail below the cron wire ceiling", async () => {
    const replyPartOutcomes = Array.from({ length: MAX_AGENT_REPLY_PARTS }, (_, partIndex) => ({
      partIndex,
      partType: "failure" as const,
      status: "failed" as const,
      code: "artifact_integrity_failed" as const,
      message: "Reply part failed before destination delivery.",
    }));
    const summary = (index: number) => ({
      projection: "summary" as const,
      runId: `cron:${"r".repeat(700)}:${String(index)}`,
      jobId: `job-${String(index % 64)}`,
      scheduledAt: "2026-08-14T10:00:00.000Z",
      orderedAt: "2026-08-14T10:00:00.000Z",
      sequence: index + 1,
      trigger: "scheduled" as const,
      status: "failed" as const,
      startedAt: "2026-08-14T10:00:00.000Z",
      completedAt: "2026-08-14T10:00:01.000Z",
      artifactRunId: "a".repeat(512),
      text: "t".repeat(2 * 1024),
      error: "e".repeat(512),
      failureKind: "f".repeat(128),
      blockedByRunId: `cron:${"b".repeat(700)}`,
      replyPartOutcomes: replyPartOutcomes.slice(0, MAX_CRON_OPERATOR_SUMMARY_REPLY_PART_OUTCOMES),
      eventCount: 30,
      fieldsTruncated: ["text" as const],
    });
    const runs = Array.from({ length: MAX_CRON_OPERATOR_RUN_PAGE }, (_, index) => summary(index));
    const legacy = { runs: runs.map((run) => ({
      ...run,
      events: Array.from({ length: 30 }, () => ({ type: "runtime_warning", message: "x".repeat(350) })),
    })) };
    expect(Buffer.byteLength(JSON.stringify(legacy), "utf8")).toBeGreaterThan(1024 * 1024);
    const detail = {
      ...summary(0),
      projection: "detail" as const,
      text: "d".repeat(128 * 1024),
      replyPartOutcomes,
      eventCount: 30,
      events: Array.from({ length: 30 }, (_, index) => ({
        type: "runtime_warning" as const,
        warningKind: "probe",
        message: `${String(index)}:${"y".repeat(8 * 1024)}`,
      })),
      eventsIncluded: 30,
    };
    expect(runs.every((run) =>
      run.replyPartOutcomes.length === MAX_CRON_OPERATOR_SUMMARY_REPLY_PART_OUTCOMES)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify({ runs, nextCursor: "older-page" }), "utf8"))
      .toBeLessThan(MAX_CRON_OPERATOR_RESPONSE_BYTES);
    const cron: CronOperatorService = {
      overview: () => ({
        generatedAt: "2026-08-14T10:00:00.000Z",
        actionsEnabled: false,
        jobs: Array.from({ length: 64 }, (_, index) => ({
          jobId: `job-${String(index)}`,
          expression: "*".repeat(256),
          timezone: "Z".repeat(128),
          conversationId: "c".repeat(512),
          configured: true,
          declaredEnabled: true,
          effectiveEnabled: true,
          health: "unhealthy" as const,
          lastRun: { ...summary(index), jobId: `job-${String(index)}` },
        })),
      }),
      runs: ({ before }) => before === undefined ? { runs, nextCursor: "older-page" } : { runs: [summary(100)] },
      run: () => detail,
      configView: () => ({ id: "cron", label: "Cron", status: "active", fields: [] }),
      runNow: () => { throw new CronOperatorError("actions_disabled", "disabled", 403); },
      setEffectiveEnabled: () => { throw new CronOperatorError("actions_disabled", "disabled", 403); },
    };
    running = await startTuiAdapter({ responder: scriptedResponder(async () => ({ text: "ok" })), cron });

    for (const path of [
      "/v1/cron",
      "/v1/cron/jobs/job-0/runs?limit=100",
      "/v1/cron/jobs/job-0/runs?limit=100&before=older-page",
      `/v1/cron/jobs/job-0/runs/${encodeURIComponent(detail.runId)}`,
    ]) {
      const response = await fetch(`${running.baseUrl}${path}`);
      expect(response.status).toBe(200);
      const serialized = await response.text();
      expect(Buffer.byteLength(serialized, "utf8")).toBeLessThan(MAX_CRON_OPERATOR_RESPONSE_BYTES);
      expect(() => JSON.parse(serialized)).not.toThrow();
    }
  });

  it("rejects swapping getters through the compiled public cron parser boundary without reading them", () => {
    const summary = (overrides: Record<string, unknown> = {}) => ({
      projection: "summary",
      runId: "cron:digest:2026-08-14T10:00:00.000Z",
      jobId: "digest",
      scheduledAt: "2026-08-14T10:00:00.000Z",
      orderedAt: "2026-08-14T10:00:00.000Z",
      sequence: 1,
      trigger: "scheduled",
      status: "succeeded",
      eventCount: 1,
      ...overrides,
    });
    const probes: Array<{ readonly parse: () => unknown; readonly reads: () => number }> = [];

    let expressionReads = 0;
    const job = {
      jobId: "digest",
      conversationId: "cron:digest",
      configured: true,
      declaredEnabled: true,
      effectiveEnabled: true,
      health: "healthy",
    };
    Object.defineProperty(job, "expression", {
      enumerable: true,
      get() {
        expressionReads += 1;
        return expressionReads === 1 ? "0 10 * * *" : "s".repeat(1_066);
      },
    });
    probes.push({ parse: () => parseCronOperatorJob(job), reads: () => expressionReads });

    let reasonReads = 0;
    const overview = { generatedAt: "2026-08-14T10:00:00.000Z", actionsEnabled: false, jobs: [] };
    Object.defineProperty(overview, "degradedReason", {
      enumerable: true,
      get() {
        reasonReads += 1;
        return reasonReads === 1 ? "bounded" : "s".repeat(4_097);
      },
    });
    probes.push({ parse: () => parseCronOperatorOverview(overview), reads: () => reasonReads });

    let runsReads = 0;
    const page = {};
    Object.defineProperty(page, "runs", {
      enumerable: true,
      get() {
        runsReads += 1;
        return runsReads === 1 ? [summary()] : Array.from({ length: 600 }, () => summary());
      },
    });
    probes.push({ parse: () => parseCronOperatorRunPage(page), reads: () => runsReads });

    let eventReads = 0;
    const events = [{ type: "runtime_warning", message: "bounded" }];
    Object.defineProperty(events, "0", {
      enumerable: true,
      get() {
        eventReads += 1;
        return eventReads === 1
          ? { type: "runtime_warning", message: "bounded" }
          : { type: "runtime_warning", message: "s".repeat(600 * 1024) };
      },
    });
    probes.push({
      parse: () => parseCronOperatorRunDetail(summary({
        projection: "detail",
        events,
        eventsIncluded: 1,
      })),
      reads: () => eventReads,
    });

    for (const probe of probes) {
      expect(probe.parse).toThrowError(/invalid cron operator/iu);
      expect(probe.reads()).toBe(0);
    }
  });

  it("keeps agent info live when the cron overview is stopped or fails", async () => {
    for (const failure of [
      () => { throw new CronOperatorError("unavailable", "registry stopped", 404); },
      async () => { throw new Error("control store failed"); },
    ]) {
      const errors: Array<{ readonly message: string; readonly data?: Readonly<Record<string, unknown>> }> = [];
      const cron = { overview: failure } as unknown as CronOperatorService;
      running = await startTuiAdapter({
        responder: scriptedResponder(async () => ({ text: "ok" })),
        cron,
        logger: {
          error: (message, data) => errors.push({ message, ...(data === undefined ? {} : { data }) }),
        },
      });

      const response = await fetch(running.infoUrl);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        schema: 1,
        capabilities: { cron: { status: "degraded", read: false, actions: false } },
      });
      expect(errors).toContainEqual({
        message: "Cron operator overview failed during TUI info.",
        data: { error: expect.stringMatching(/registry stopped|control store failed/u) },
      });

      await running.stop();
      running = undefined;
    }
  });

  it("keeps cron reads keyless while the service enforces the action opt-in", async () => {
    const cron = {
      overview: () => ({ generatedAt: "2026-08-14T10:00:00.000Z", actionsEnabled: false, jobs: [] }),
      runNow: () => { throw new CronOperatorError("actions_disabled", "Cron actions are disabled.", 403); },
      runs: () => ({ runs: [] }),
      configView: () => ({
        id: "cron",
        label: "Cron",
        status: "active" as const,
        fields: [{ id: "cron.prompt", label: "Prompt", value: "Visible prompt", source: "json" as const }],
      }),
    } as unknown as CronOperatorService;
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({ text: "ok" })),
      cron,
    });

    expect((await fetch(`${running.baseUrl}/v1/cron`)).status).toBe(200);
    expect((await fetch(`${running.baseUrl}/v1/cron/jobs/digest/runs`)).status).toBe(200);
    const configResponse = await fetch(`${running.baseUrl}/v1/cron/config-view`);
    expect(configResponse.status).toBe(200);
    await expect(configResponse.json()).resolves.toMatchObject({
      configView: { fields: [{ id: "cron.prompt", value: "Visible prompt" }] },
    });
    const mutation = await fetch(`${running.baseUrl}/v1/cron/jobs/digest/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ idempotencyKey: "must-not-run" }),
    });
    expect(mutation.status).toBe(403);
    await expect(mutation.json()).resolves.toMatchObject({
      error: { code: "actions_disabled", message: expect.stringContaining("disabled") },
    });
  });

  it("includes effort in /v1/info when configured", async () => {
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({ text: "ok" })),
      info: { label: "test-agent", model: "claude-fable-5", effort: "high" },
    });

    const info = await (await fetch(running.infoUrl)).json();

    expect(info).toEqual({
      schema: 1,
      pid: process.pid,
      capabilities: { attachments: true, restart: { supported: false, reason: "Agent is not a supervised worker." } },
      label: "test-agent",
      model: "claude-fable-5",
      effort: "high",
    });
  });

  it("includes the candidate models list in /v1/info when configured", async () => {
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({ text: "ok" })),
      info: { model: "claude-fable-5", models: ["claude-fable-5", "codex:gpt-5.5"] },
    });

    const info = await (await fetch(running.infoUrl)).json();

    expect(info).toEqual({
      schema: 1,
      pid: process.pid,
      capabilities: { attachments: true, restart: { supported: false, reason: "Agent is not a supervised worker." } },
      model: "claude-fable-5",
      models: ["claude-fable-5", "codex:gpt-5.5"],
    });
  });

  it("omits models from /v1/info when the list is empty or absent", async () => {
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({ text: "ok" })),
      info: { model: "claude-fable-5", models: [] },
    });

    const info = (await (await fetch(running.infoUrl)).json()) as Record<string, unknown>;

    expect("models" in info).toBe(false);
  });

  it("omits effort from /v1/info when not configured", async () => {
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({ text: "ok" })),
      info: { label: "test-agent", model: "claude-fable-5" },
    });

    const info = (await (await fetch(running.infoUrl)).json()) as Record<string, unknown>;

    expect("effort" in info).toBe(false);
  });

  it("includes modelOptions in /v1/info when configured", async () => {
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({ text: "ok" })),
      info: {
        model: "pi:ollama:qwen3.6",
        models: ["pi:ollama:qwen3.6", "pi:lmstudio:qwen3-8b"],
        modelOptions: {
          // A toggle-reasoning model (mode, no graded levels) and an effort model
          // (mode + levels) — both pass through /v1/info verbatim.
          "pi:ollama:qwen3.6": {
            reasoning: true,
            reasoningMode: "toggle",
            label: "qwen3.6",
            contextWindow: 131_072,
          },
          "pi:lmstudio:qwen3-8b": { effortLevels: ["low", "medium", "high"], reasoning: true, reasoningMode: "effort", label: "qwen3-8b" },
        },
      },
    });

    const info = await (await fetch(running.infoUrl)).json();

    expect(info).toEqual({
      schema: 1,
      pid: process.pid,
      capabilities: { attachments: true, restart: { supported: false, reason: "Agent is not a supervised worker." } },
      model: "pi:ollama:qwen3.6",
      models: ["pi:ollama:qwen3.6", "pi:lmstudio:qwen3-8b"],
      modelOptions: {
        "pi:ollama:qwen3.6": {
          reasoning: true,
          reasoningMode: "toggle",
          label: "qwen3.6",
          contextWindow: 131_072,
        },
        "pi:lmstudio:qwen3-8b": { effortLevels: ["low", "medium", "high"], reasoning: true, reasoningMode: "effort", label: "qwen3-8b" },
      },
    });
  });

  it("omits modelOptions from /v1/info when absent or empty", async () => {
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({ text: "ok" })),
      info: { model: "claude-fable-5", modelOptions: {} },
    });

    const info = (await (await fetch(running.infoUrl)).json()) as Record<string, unknown>;

    expect("modelOptions" in info).toBe(false);
  });

  it("passes the provider catalog through /v1/info and gates modelCatalog on the supplied service", async () => {
    const providers = [{
      id: "anthropic",
      label: "Anthropic",
      modelCount: 13,
      source: "builtin",
      configured: true,
    }] as const;
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({ text: "ok" })),
      info: { model: "claude-fable-5", providers },
    });

    const info = await (await fetch(running.infoUrl)).json() as {
      providers: unknown;
      capabilities: Record<string, unknown>;
    };
    expect(info.providers).toEqual(providers);
    expect(info.capabilities).not.toHaveProperty("modelCatalog");

    await running.stop();
    running = undefined;

    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({ text: "ok" })),
      info: { model: "claude-fable-5" },
      modelCatalog: () => ({ models: [], truncated: false }),
    });
    const withCatalog = await (await fetch(running.infoUrl)).json() as {
      capabilities: Record<string, unknown>;
    };
    expect(withCatalog.capabilities).toMatchObject({ modelCatalog: { version: 1, maxPageSize: 200 } });
  });

  it("validates and serves the /v1/models catalog through the injected provider", async () => {
    const requests: unknown[] = [];
    running = await startTuiAdapter({
      apiKey: "fixture-secret",
      responder: scriptedResponder(async () => ({ text: "ok" })),
      modelCatalog: (request) => {
        requests.push(request);
        return {
          models: [{
            id: "claude-sonnet-4-6",
            name: "Claude Sonnet 4.6",
            provider: "anthropic",
            providerLabel: "Anthropic",
          }],
          nextCursor: "claude-sonnet-4-6",
          truncated: true,
        };
      },
    });
    const headers = { authorization: "Bearer fixture-secret" };

    expect((await fetch(`${running.baseUrl}/v1/models?provider=anthropic`)).status).toBe(200);

    const ok = await fetch(`${running.baseUrl}/v1/models?provider=anthropic&limit=10`, { headers });
    expect(ok.status).toBe(200);
    await expect(ok.json()).resolves.toEqual({
      models: [{
        id: "claude-sonnet-4-6",
        name: "Claude Sonnet 4.6",
        provider: "anthropic",
        providerLabel: "Anthropic",
      }],
      nextCursor: "claude-sonnet-4-6",
      truncated: true,
    });
    expect(requests).toEqual([{ provider: "anthropic", limit: 100 }, { provider: "anthropic", limit: 10 }]);

    // Missing provider/q, and out-of-range limit, are client errors.
    expect((await fetch(`${running.baseUrl}/v1/models`, { headers })).status).toBe(400);
    expect((await fetch(`${running.baseUrl}/v1/models?provider=anthropic&limit=999`, { headers })).status).toBe(400);

    const search = await fetch(`${running.baseUrl}/v1/models?q=claude&limit=5`, { headers });
    expect(search.status).toBe(200);
    expect(requests).toContainEqual({ query: "claude", limit: 5 });

    // The two listing modes are mutually exclusive: suppliers service
    // `provider` and ignore `q`, so accepting both would answer a search with a
    // provider-scoped page. Reject it instead of silently answering the wrong
    // question, and never reach the supplier.
    const both = await fetch(`${running.baseUrl}/v1/models?provider=anthropic&q=claude&limit=10`, { headers });
    expect(both.status).toBe(400);
    await expect(both.json()).resolves.toMatchObject({
      error: { code: "invalid_request", message: "provider and q are mutually exclusive." },
    });
    expect(requests).not.toContainEqual({ provider: "anthropic", query: "claude", limit: 10 });
  });

  it("404s /v1/models when no catalog service is supplied", async () => {
    running = await startTuiAdapter({ responder: scriptedResponder(async () => ({ text: "ok" })) });

    expect((await fetch(`${running.baseUrl}/v1/models?provider=anthropic`)).status).toBe(404);
  });

  it("accepts an info PROVIDER function and resolves it fresh on every /v1/info request", async () => {
    let calls = 0;
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({ text: "ok" })),
      info: () => {
        calls += 1;
        return { model: "claude-fable-5", models: [`model-${calls}`] };
      },
    });

    const first = (await (await fetch(running.infoUrl)).json()) as { models: string[] };
    const second = (await (await fetch(running.infoUrl)).json()) as { models: string[] };

    expect(first.models).toEqual(["model-1"]);
    expect(second.models).toEqual(["model-2"]);
  });

  it("reports a 500 (not a crash) when the info provider rejects", async () => {
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({ text: "ok" })),
      info: async () => {
        throw new Error("discovery exploded");
      },
    });

    const response = await fetch(running.infoUrl);

    expect(response.status).toBe(500);
    expect(((await response.json()) as { error: { message: string } }).error.message).toContain("discovery exploded");
  });

  it("accepts an ASYNC info provider function (returning a promise)", async () => {
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({ text: "ok" })),
      info: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { model: "claude-fable-5", modelOptions: { "claude-fable-5": { reasoning: true } } };
      },
    });

    const info = await (await fetch(running.infoUrl)).json();

    expect(info).toEqual({
      schema: 1,
      pid: process.pid,
      capabilities: { attachments: true, restart: { supported: false, reason: "Agent is not a supervised worker." } },
      model: "claude-fable-5",
      modelOptions: { "claude-fable-5": { reasoning: true } },
    });
  });

  it("streams the full callback sequence as NDJSON frames in order", async () => {
    running = await startTuiAdapter({
      responder: scriptedResponder(async (request, stream) => {
        expect(request.conversationId).toBe("tui:main");
        expect(request.metadata?.source).toBe("tui");
        await stream.status?.("Thinking…");
        await stream.event?.({ type: "assistant_thought", text: "let me look" });
        await stream.event?.({ type: "tool_call_started", id: "t1", name: "bash", arguments: { command: "ls" } });
        await stream.event?.({ type: "tool_call_progress", id: "t1", partialResult: "a.txt\n" });
        await stream.event?.({ type: "tool_call_completed", id: "t1", content: "a.txt\nb.txt", isError: false, executionMs: 12 });
        await stream.event?.({ type: "usage_update", cumulativeUsd: 0.02, tokens: { input: 5, output: 9, cacheRead: 0, cacheCreation: 0 } });
        await stream.append("Here");
        await stream.append(" you go.");
        return { text: "Here you go.", metadata: { runId: "r1" } };
      }),
    });

    const response = await postTurn(running.baseUrl, { conversationId: "tui:main", text: "list files" });
    expect(response.headers.get("content-type")).toContain("application/x-ndjson");
    const frames = await readFrames(response);

    expect(frames).toEqual([
      { kind: "status", text: "Thinking…" },
      { kind: "event", event: { type: "assistant_thought", text: "let me look" } },
      { kind: "event", event: { type: "tool_call_started", id: "t1", name: "bash", arguments: { command: "ls" } } },
      { kind: "event", event: { type: "tool_call_progress", id: "t1", partialResult: "a.txt\n" } },
      { kind: "event", event: { type: "tool_call_completed", id: "t1", content: "a.txt\nb.txt", isError: false, executionMs: 12 } },
      { kind: "event", event: { type: "usage_update", cumulativeUsd: 0.02, tokens: { input: 5, output: 9, cacheRead: 0, cacheCreation: 0 } } },
      { kind: "append", delta: "Here" },
      { kind: "append", delta: " you go." },
      { kind: "finish", finalText: "Here you go.", metadata: { runId: "r1" } },
    ]);
  });

  it("accepts attachment-only web turns and preserves web metadata with a TUI override mirror", async () => {
    const requests: AgentRequestBase[] = [];
    running = await startTuiAdapter({
      responder: scriptedResponder(async (request) => {
        requests.push(request);
        return { text: "received" };
      }),
    });

    const data = Buffer.from("hello from the browser", "utf8").toString("base64");
    const frames = await readFrames(await postTurn(running.baseUrl, {
      client: "web",
      conversationId: "web:thread-1",
      metadata: { web: { model: "claude:claude-opus-4-8", effort: "high", ownerText: "" } },
      processJobWakeDeliveryKey: "process-job:web-wake",
      attachments: [{
        kind: "document",
        mimeType: "text/plain",
        data,
        name: "note.txt",
        sizeBytes: 22,
      }],
    }));

    expect(frames).toEqual([{ kind: "finish", finalText: "received" }]);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      conversationId: "web:thread-1",
      text: "",
      metadata: {
        source: "web",
        web: { model: "claude:claude-opus-4-8", effort: "high", ownerText: "" },
        tui: { model: "claude:claude-opus-4-8", effort: "high" },
        webRequestId: expect.any(String),
      },
      attachments: [{
        kind: "document",
        mimeType: "text/plain",
        data,
        name: "note.txt",
        text: "hello from the browser",
        sizeBytes: 22,
      }],
    });
    expect(Object.getOwnPropertyDescriptor(
      requests[0]?.metadata,
      Symbol.for("mono-agent.process-job-wake.delivery-key.v1"),
    )).toMatchObject({ value: "process-job:web-wake", enumerable: false });
    expect(JSON.stringify(requests[0]?.metadata)).not.toContain("process-job:web-wake");
    await readFrames(await postTurn(running.baseUrl, { client: "web", conversationId: "web:thread-1",
      text: "Hi", metadata: { web: { ownerText: "Longer forged owner text", model: "sample" } } }));
    expect(requests[1]?.metadata).toMatchObject({ web: { model: "sample" } });
    expect((requests[1]?.metadata?.web as { ownerText?: string }).ownerText).toBeUndefined();
  });

  it("emits a terminal error frame with cancelled=true for a cancelled turn", async () => {
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => {
        throw new AgentResponseCancelledError();
      }),
    });

    const frames = await readFrames(await postTurn(running.baseUrl, { conversationId: "c", text: "hi" }));

    expect(frames).toEqual([
      { kind: "error", message: "Agent response was cancelled.", cancelled: true },
    ]);
  });

  it("emits a terminal error frame for a failed turn", async () => {
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => {
        throw new Error("model exploded");
      }),
    });

    const frames = await readFrames(await postTurn(running.baseUrl, { conversationId: "c", text: "hi" }));

    expect(frames).toEqual([{ kind: "error", message: "model exploded", cancelled: false }]);
  });

  it("aborts the in-flight turn when the client socket closes mid-stream", async () => {
    let sawAbort: Promise<void> | undefined;
    running = await startTuiAdapter({
      responder: scriptedResponder(async (request, stream) => {
        await stream.append("started");
        sawAbort = new Promise((resolve) => {
          request.abortSignal.addEventListener("abort", () => resolve(), { once: true });
        });
        await sawAbort;
        throw new AgentResponseCancelledError();
      }),
    });

    const controller = new AbortController();
    const responsePromise = postTurn(running.baseUrl, { conversationId: "c", text: "hi" });
    const response = await responsePromise;
    const reader = response.body!.getReader();
    await reader.read(); // first chunk arrived — the turn is in flight
    controller.abort();
    await reader.cancel(); // tear down the client side of the socket

    // The server-side abort must fire (fail the test via timeout otherwise).
    await expect(
      Promise.race([
        sawAbort,
        new Promise((_, reject) => setTimeout(() => reject(new Error("abort never fired")), 4000)),
      ]),
    ).resolves.toBeUndefined();
  });

  it("aborts active turns and bounds repeated shutdown calls", async () => {
    let enteredResolve: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    let requestSignal: AbortSignal | undefined;
    running = await startTuiAdapter({
      responder: scriptedResponder(async (request) => {
        requestSignal = request.abortSignal;
        enteredResolve?.();
        return await new Promise<AgentResponse>(() => undefined);
      }),
    });

    const response = await postTurn(running.baseUrl, { conversationId: "c", text: "hi" });
    await entered;
    const startedAt = Date.now();
    const firstStop = running.stop();
    expect(running.stop()).toBe(firstStop);
    await firstStop;

    expect(requestSignal?.aborted).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(1_500);
    await response.body?.cancel();
    running = undefined;
  });

  it("routes explicit cancel to responder.cancel and 501s when unsupported", async () => {
    const cancelled: Array<[string, unknown]> = [];
    running = await startTuiAdapter({
      responder: scriptedResponder(
        async () => ({ text: "ok" }),
        (conversationId, reason) => void cancelled.push([conversationId, reason]),
      ),
    });

    const accepted = await fetch(`${running.baseUrl}/v1/conversations/tui%3Amain/cancel`, { method: "POST" });
    expect(accepted.status).toBe(202);
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]?.[0]).toBe("tui:main");
    const reason = cancelled[0]?.[1];
    expect(isChannelUserCancelReason(reason)).toBe(true);
    if (!isChannelUserCancelReason(reason)) throw new Error("Expected a branded TUI cancellation reason.");
    expect(reason.channel).toBe("TUI");

    await running.stop();
    running = await startTuiAdapter({ responder: scriptedResponder(async () => ({ text: "ok" })) });
    const unsupported = await fetch(`${running.baseUrl}/v1/conversations/c/cancel`, { method: "POST" });
    expect(unsupported.status).toBe(501);
  });

  it("advertises keyless durable verbatim history append", async () => {
    const recorded: Array<[string, string, string | undefined]> = [];
    running = await startTuiAdapter({
      apiKey: "fixture-secret",
      responder: {
        ...scriptedResponder(async () => ({ text: "ok" })),
        async deliverVerbatim(conversationId, text, options) {
          recorded.push([conversationId, text, options?.idempotencyKey]);
        },
      },
    });

    const info = await (await fetch(running.infoUrl, {
      headers: { authorization: "Bearer fixture-secret" },
    })).json() as { capabilities: Record<string, boolean> };
    expect(info.capabilities).toEqual({ attachments: true, restart: { supported: false, reason: "Agent is not a supervised worker." }, historyAppend: true });

    const url = `${running.baseUrl}/v1/conversations/web%3Anotification-1/verbatim`;

    const accepted = await fetch(url, {
      method: "POST",
      headers: {
        authorization: "Bearer fixture-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({ text: "Morning brief", idempotencyKey: "cron:job:one" }),
    });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ recorded: true, conversationId: "web:notification-1" });
    expect(recorded).toEqual([["web:notification-1", "Morning brief", "cron:job:one"]]);
  });

  it.each([true, false])("advertises only supported forks and returns bounded typed receipts (supported: %s)", async supported => {
    const text = "Fictional checkpoint";
    const receipt = { status: "duplicate", bytes: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex"), accounting: null } as const;
    const forkContext = vi.fn<NonNullable<AgentResponder["forkContext"]>>(async (_parent, request) => {
      if (request.idempotencyKey === "conflict") return { status: "failed", reason: "conflict_not_empty" };
      if (request.idempotencyKey === "cancel") throw new AgentResponseCancelledError("Cancelled before admission");
      if (request.idempotencyKey === "busy") throw Object.assign(new Error("busy"), { failureKind: "native_switch_busy", details: { retryable: true } });
      if (request.idempotencyKey === "exception") throw new Error("private diagnostics");
      return { ...receipt, text };
    });
    running = await startTuiAdapter({ compactionPreviewBearer: "fixture-owner", responder: {
      respond: async () => ({ text: "unused" }), getCompactionPreview: async () => undefined, ...(supported ? { forkContext } : {}),
    } });
    const info = await (await fetch(running.infoUrl)).json() as { capabilities: Record<string, unknown> };
    const url = `${running.baseUrl}/v1/conversations/web%3Aparent/context-forks`;
    const request = { childConversationId: "web:child", boundary: { kind: "all" }, idempotencyKey: "key" };
    const post = (patch = {}, headers = {}) => fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ ...request, ...patch }) });
    const response = await post();
    expect(response.headers.get("cache-control")).toContain("no-store");
    if (!supported) {
      expect(info.capabilities.contextFork).toBeUndefined();
      expect(response.status).toBe(501);
      expect(await response.json()).toEqual({ status: "failed", reason: "unsupported" });
      return;
    }
    expect(info.capabilities.contextFork).toEqual({ version: 1, maxTextBytes: 32768 });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(receipt);
    expect(forkContext).toHaveBeenCalledWith("web:parent", request, expect.any(AbortSignal));
    expect((await post({ childConversationId: "web:parent" })).status).toBe(400);
    expect((await post({ extra: { ownerText: "é".repeat(2049) } })).status).toBe(400);
    expect(forkContext).toHaveBeenCalledOnce();
    const optIn = { authorization: "Bearer fixture-owner", "x-mono-compaction-preview-challenge": "abcdef01-2345-4678-89ab-cdef01234567" };
    expect(await (await post({}, { ...optIn, authorization: "Bearer wrong" })).json()).toEqual(receipt);
    expect(await (await post({}, { authorization: optIn.authorization })).json()).toEqual(receipt);
    expect(await (await post({ childConversationId: "other:child" }, optIn)).json()).toEqual(receipt);
    expect(await (await post({}, optIn)).json()).toEqual({ ...receipt, text });
    expect((await post({ idempotencyKey: "conflict" })).status).toBe(409);
    const cancelled = await post({ idempotencyKey: "cancel" });
    expect(cancelled.status).toBe(422);
    expect(await cancelled.json()).toEqual({ status: "failed", reason: "cancelled" });
    const busy = await post({ idempotencyKey: "busy" });
    expect(busy.status).toBe(500);
    expect(await busy.json()).toEqual({ status: "failed", reason: "storage_failed" });
    const error = await post({ idempotencyKey: "exception" });
    expect(error.status).toBe(500);
    expect(await error.text()).not.toContain("private diagnostics");
  });

  it("advertises, validates, and maps canonical context import results", async () => {
    const imported: Array<[string, string, string]> = [];
    running = await startTuiAdapter({
      apiKey: "fixture-secret",
      responder: {
        ...scriptedResponder(async () => ({ text: "ok" })),
        async importContext(conversationId, request) {
          imported.push([conversationId, request.text, request.idempotencyKey]);
          return request.idempotencyKey === "conflict"
            ? { status: "conflict", reason: "conversation_not_empty" }
            : request.idempotencyKey === "duplicate"
              ? { status: "duplicate" }
              : { status: "appended" };
        },
      },
    });

    const info = await (await fetch(running.infoUrl, {
      headers: { authorization: "Bearer fixture-secret" },
    })).json() as { capabilities: Record<string, unknown> };
    expect(info.capabilities).toMatchObject({ contextImport: { version: 1, maxTextBytes: 32_768 } });

    const url = `${running.baseUrl}/v1/conversations/web%3Acron%3Ajob-1/context-imports`;

    const post = async (body: unknown) => await fetch(url, {
      method: "POST",
      headers: { authorization: "Bearer fixture-secret", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const appended = await post({ text: "quote \" slash \\ control \u0000 and 東京", idempotencyKey: "run:1" });
    expect(appended.status).toBe(200);
    expect(appended.headers.get("cache-control")).toContain("no-store");
    expect(await appended.json()).toEqual({
      imported: true,
      status: "appended",
      conversationId: "web:cron:job-1",
    });
    expect((await post({ text: "same", idempotencyKey: "duplicate" })).status).toBe(200);
    const conflict = await post({ text: "other", idempotencyKey: "conflict" });
    expect(conflict.status).toBe(409);
    expect(conflict.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    expect(await conflict.json()).toEqual({
      error: {
        code: "context_import_conflict",
        message: "Canonical context import conflicts with existing history.",
        reason: "conversation_not_empty",
      },
    });
    const blankText = await post({ text: " \t\n", idempotencyKey: "k" });
    expect(blankText.status).toBe(400);
    expect(blankText.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    expect(await blankText.json()).toEqual({
      error: { code: "invalid_request", message: "text must be a string within the context import byte limit." },
    });
    expect((await post({ text: "x", idempotencyKey: " \t\n" })).status).toBe(400);
    expect((await post({ text: "  opaque  ", idempotencyKey: "  opaque-key  " })).status).toBe(200);
    expect((await post({ text: "x", idempotencyKey: "k", extra: true })).status).toBe(400);
    expect((await post({ text: "x".repeat(32_769), idempotencyKey: "k" })).status).toBe(400);
    expect((await post({ text: "x", idempotencyKey: "é".repeat(257) })).status).toBe(400);
    expect(imported[0]).toEqual(["web:cron:job-1", "quote \" slash \\ control \u0000 and 東京", "run:1"]);
    expect(imported).toContainEqual(["web:cron:job-1", "  opaque  ", "  opaque-key  "]);

    const exactEscaped = JSON.stringify({ text: "\u0000".repeat(32_768), idempotencyKey: "\u0001".repeat(512) });
    expect(Buffer.byteLength(exactEscaped, "utf8")).toBe(199_711);
    const escapedResponse = await fetch(url, {
      method: "POST",
      headers: { authorization: "Bearer fixture-secret", "content-type": "application/json" },
      body: exactEscaped,
    });
    expect(escapedResponse.status).toBe(200);
    expect((await post({ text: "é".repeat(16_384), idempotencyKey: "é".repeat(256) })).status).toBe(200);

    const exactConversation = "é".repeat(2_048);
    const exactConversationResponse = await fetch(
      `${running.baseUrl}/v1/conversations/${encodeURIComponent(exactConversation)}/context-imports`,
      {
        method: "POST",
        headers: { authorization: "Bearer fixture-secret", "content-type": "application/json" },
        body: JSON.stringify({ text: "x", idempotencyKey: "boundary" }),
      },
    );
    expect(exactConversationResponse.status).toBe(200);
  });

  it("marks context import parser and validation responses private before parsing", async () => {
    const importContext = vi.fn(async () => ({ status: "appended" as const }));
    running = await startTuiAdapter({
      apiKey: "fixture-secret",
      responder: { ...scriptedResponder(async () => ({ text: "ok" })), importContext },
    });
    const url = `${running.baseUrl}/v1/conversations/c/context-imports`;
    const request = async (body: string, authorization = true) => await fetch(url, {
      method: "POST",
      headers: {
        ...(authorization ? { authorization: "Bearer fixture-secret" } : {}),
        "content-type": "application/json",
      },
      body,
    });
    const cases = [
      await request(JSON.stringify({ text: "snapshot", idempotencyKey: "run:1" }), false),
      await request('{"text":'),
      await request(JSON.stringify({ text: "x".repeat(200_000), idempotencyKey: "run:1" })),
      await request(JSON.stringify({ text: " \t\n", idempotencyKey: "run:1" })),
    ];

    expect(cases.map((response) => response.status)).toEqual([200, 400, 413, 400]);
    for (const response of cases) {
      expect(response.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    }
    expect(importContext).toHaveBeenCalledOnce();
  });

  it("keeps context import positively absent for legacy responders", async () => {
    running = await startTuiAdapter({ responder: scriptedResponder(async () => ({ text: "ok" })) });
    const info = await (await fetch(running.infoUrl)).json() as { capabilities: Record<string, unknown> };
    expect(info.capabilities).not.toHaveProperty("contextImport");
    const response = await fetch(`${running.baseUrl}/v1/conversations/c/context-imports`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "x", idempotencyKey: "k" }),
    });
    expect(response.status).toBe(501);
    expect(response.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    expect(await response.json()).toEqual({
      error: {
        code: "context_import_unsupported",
        message: "This responder does not support canonical context import.",
        reason: "unsupported",
      },
    });
  });

  it("sanitizes context import operational failures while logging their detail", async () => {
    const error = vi.fn();
    running = await startTuiAdapter({
      logger: { error },
      responder: {
        ...scriptedResponder(async () => ({ text: "ok" })),
        async importContext() {
          throw new Error("database failure at /srv/agent-secret/history.sqlite");
        },
      },
    });
    const response = await fetch(`${running.baseUrl}/v1/conversations/c/context-imports`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "snapshot", idempotencyKey: "run:1" }),
    });

    expect(response.status).toBe(500);
    expect(response.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    const body = await response.json();
    expect(body).toEqual({
      error: {
        code: "context_import_failed",
        message: "Canonical context import failed.",
        reason: "operation_failed",
      },
    });
    expect(JSON.stringify(body)).not.toContain("/srv/agent-secret");
    expect(error).toHaveBeenCalledWith("TUI context import failed.", {
      error: "database failure at /srv/agent-secret/history.sqlite",
    });
  });

  it("advertises live input and holds the request until the active run settles it", async () => {
    let markOffered!: (request: AgentLiveInputRequest) => void;
    const offers: AgentLiveInputRequest[] = [];
    const offered = new Promise<AgentLiveInputRequest>((resolve) => { markOffered = resolve; });
    let settle!: (value: AgentLiveInputSettlement) => void;
    const settled = new Promise<AgentLiveInputSettlement>((resolve) => { settle = resolve; });
    running = await startTuiAdapter({
      responder: {
        ...scriptedResponder(async () => ({ text: "ok" })),
        offerLiveInput(request) {
          offers.push(request);
          markOffered(request);
          return { status: "accepted", settled };
        },
      },
    });

    const info = await (await fetch(running.infoUrl)).json() as { capabilities: Record<string, boolean> };
    expect(info.capabilities).toEqual({ attachments: true, restart: { supported: false, reason: "Agent is not a supervised worker." }, liveInput: true });
    const responsePromise = fetch(`${running.baseUrl}/v1/conversations/web%3Athread-1/live-input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "input-1",
        text: "Use the latest requirements",
        ownerText: "Use the latest requirements",
        receivedAt: "2026-07-21T09:00:00.000Z",
        deliveryKey: "process-job:job-1",
      }),
    });
    await expect(offered).resolves.toEqual({
      conversationId: "web:thread-1",
      id: "input-1",
      text: "Use the latest requirements",
      ownerText: "Use the latest requirements",
      receivedAt: "2026-07-21T09:00:00.000Z",
      deliveryKey: "process-job:job-1",
    });
    settle({ status: "applied", runId: "run-1" });
    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "applied", runId: "run-1" });
    const oversized = await fetch(`${running.baseUrl}/v1/conversations/web%3Athread-1/live-input`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "input-2", text: "Hi", ownerText: "Longer forged owner text",
        receivedAt: "2026-07-21T09:00:00.000Z" }),
    });
    expect(oversized.status).toBe(200);
    expect(offers[1]?.ownerText).toBeUndefined();
  });

  it("does not advertise targeting for an ownership-only responder", async () => {
    running = await startTuiAdapter({
      responder: {
        liveInputOwnership: { version: 1 },
        async respond() {
          return { text: "done" };
        },
      },
    });

    const info = await (await fetch(running.infoUrl)).json() as { capabilities: Record<string, unknown> };
    expect(info.capabilities).toEqual({ attachments: true, restart: { supported: false, reason: "Agent is not a supervised worker." } });
  });

  it("holds a Web-targeted offer until the exact turn publishes mailbox ownership", async () => {
    let activeRequest: AgentRequestBase | undefined;
    let finishTurn!: () => void;
    const turnFinished = new Promise<void>((resolve) => { finishTurn = resolve; });
    let offered: AgentLiveInputRequest | undefined;
    const responder: AgentResponder = {
      liveInputOwnership: { version: 1 },
      async respond(request) {
        activeRequest = request;
        await turnFinished;
        return { text: "done" };
      },
      offerLiveInput(request) {
        offered = request;
        return { status: "accepted", settled: Promise.resolve({ status: "applied", runId: "run-owned" }) };
      },
    };
    running = await startTuiAdapter({ responder });
    await expect((await fetch(running.infoUrl)).json()).resolves.toMatchObject({
      capabilities: { liveInput: true, liveInputTargeting: { version: 1 } },
    });

    const turnResponse = await postTurn(running.baseUrl, {
      conversationId: "web:thread-1",
      text: "Initial task",
      client: "web",
      metadata: { web: { turnId: "web-turn-1" } },
    });
    const liveResponse = fetch(`${running.baseUrl}/v1/conversations/web%3Athread-1/live-input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "input-1",
        text: "Use the exact target",
        receivedAt: "2026-07-21T09:00:00.000Z",
        targetTurnId: "web-turn-1",
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(offered).toBeUndefined();

    activeRequest?.onLiveInputOwnership?.({ status: "ready", runId: "run-owned" });
    await expect((await liveResponse).json()).resolves.toEqual({ status: "applied", runId: "run-owned" });
    expect(offered).toMatchObject({
      conversationId: "web:thread-1",
      id: "input-1",
      targetRunId: "run-owned",
    });

    finishTurn();
    await readFrames(turnResponse);
  });

  it("rejects repeated duplicate Web turn keys without leaking controllers or disturbing the original target", async () => {
    let activeRequest: AgentRequestBase | undefined;
    let finishTurn!: () => void;
    const turnFinished = new Promise<void>((resolve) => { finishTurn = resolve; });
    const abortSpy = vi.spyOn(AbortController.prototype, "abort");
    running = await startTuiAdapter({
      responder: {
        liveInputOwnership: { version: 1 },
        async respond(request) {
          activeRequest = request;
          await turnFinished;
          return { text: "done" };
        },
        offerLiveInput(request) {
          return {
            status: "accepted",
            settled: Promise.resolve({ status: "applied", runId: request.targetRunId! }),
          };
        },
      },
    });
    const body = {
      conversationId: "web:duplicate-target",
      text: "Initial task",
      client: "web",
      metadata: { web: { turnId: "same-web-turn" } },
    };
    const original = await postTurn(running.baseUrl, body);

    for (let index = 0; index < 2; index += 1) {
      const duplicate = await postTurn(running.baseUrl, body);
      expect(duplicate.status).toBe(400);
      await expect(duplicate.json()).resolves.toMatchObject({ error: { code: "invalid_request" } });
    }
    expect(activeRequest?.abortSignal.aborted).toBe(false);
    activeRequest?.onLiveInputOwnership?.({ status: "ready", runId: "original-run" });
    const liveResponse = await fetch(`${running.baseUrl}/v1/conversations/web%3Aduplicate-target/live-input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "input-original",
        text: "Reach only the original",
        receivedAt: "2026-07-21T09:00:00.000Z",
        targetTurnId: "same-web-turn",
      }),
    });
    expect(await liveResponse.json()).toEqual({ status: "applied", runId: "original-run" });

    finishTurn();
    await readFrames(original);
    abortSpy.mockClear();
    await running.stop();
    expect(abortSpy).not.toHaveBeenCalled();
    running = undefined;
  });

  it("detaches a pending targeted offer on closure and never steers a successor", async () => {
    let activeRequest: AgentRequestBase | undefined;
    let finishTurn!: () => void;
    const turnFinished = new Promise<void>((resolve) => { finishTurn = resolve; });
    const offered: AgentLiveInputRequest[] = [];
    running = await startTuiAdapter({
      responder: {
        liveInputOwnership: { version: 1 },
        async respond(request) {
          activeRequest = request;
          await turnFinished;
          return { text: "done" };
        },
        offerLiveInput(request) {
          offered.push(request);
          return { status: "unavailable", reason: "inactive" };
        },
      },
    });
    const turnResponse = await postTurn(running.baseUrl, {
      conversationId: "web:thread-1",
      text: "Initial task",
      client: "web",
      metadata: { web: { turnId: "web-turn-1" } },
    });
    const liveResponse = fetch(`${running.baseUrl}/v1/conversations/web%3Athread-1/live-input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "input-closed",
        text: "Do not send later",
        receivedAt: "2026-07-21T09:00:00.000Z",
        targetTurnId: "web-turn-1",
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    activeRequest?.onLiveInputOwnership?.({ status: "closed", reason: "closed" });

    await expect((await liveResponse).json()).resolves.toEqual({ status: "unavailable", reason: "inactive" });
    expect(offered).toEqual([]);
    activeRequest?.onLiveInputOwnership?.({ status: "ready", runId: "successor-run" });
    expect(offered).toEqual([]);

    finishTurn();
    await readFrames(turnResponse);
  });

  it("rejects mismatched explicit run ownership without offering live input", async () => {
    let activeRequest: AgentRequestBase | undefined;
    let finishTurn!: () => void;
    const turnFinished = new Promise<void>((resolve) => { finishTurn = resolve; });
    const offered: AgentLiveInputRequest[] = [];
    running = await startTuiAdapter({
      responder: {
        liveInputOwnership: { version: 1 },
        async respond(request) {
          activeRequest = request;
          await turnFinished;
          return { text: "done" };
        },
        offerLiveInput(request) {
          offered.push(request);
          return { status: "unavailable", reason: "inactive" };
        },
      },
    });
    const turnResponse = await postTurn(running.baseUrl, {
      conversationId: "web:thread-1",
      text: "Initial task",
      client: "web",
      metadata: { web: { turnId: "web-turn-1" } },
    });
    activeRequest?.onLiveInputOwnership?.({ status: "ready", runId: "run-owned" });
    const response = await fetch(`${running.baseUrl}/v1/conversations/web%3Athread-1/live-input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "input-wrong-run",
        text: "Do not offer",
        receivedAt: "2026-07-21T09:00:00.000Z",
        targetTurnId: "web-turn-1",
        targetRunId: "run-wrong",
      }),
    });
    expect(await response.json()).toEqual({ status: "unavailable", reason: "inactive" });
    expect(offered).toEqual([]);

    finishTurn();
    await readFrames(turnResponse);
  });

  it("detaches an exact-turn waiter before its owned timeout response", async () => {
    let activeRequest: AgentRequestBase | undefined;
    let finishTurn!: () => void;
    const turnFinished = new Promise<void>((resolve) => { finishTurn = resolve; });
    const offered: AgentLiveInputRequest[] = [];
    let expireWaiter: (() => void) | undefined;
    const nativeSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((...parameters: Parameters<typeof setTimeout>) => {
      const [callback, delay, ...args] = parameters;
      if (delay === 10 * 60 * 1_000) {
        expireWaiter = () => { callback(...args); };
        return { unref() {} } as ReturnType<typeof setTimeout>;
      }
      return nativeSetTimeout(...parameters);
    }) as typeof setTimeout);
    running = await startTuiAdapter({
      responder: {
        liveInputOwnership: { version: 1 },
        async respond(request) {
          activeRequest = request;
          await turnFinished;
          return { text: "done" };
        },
        offerLiveInput(request) {
          offered.push(request);
          return { status: "unavailable", reason: "inactive" };
        },
      },
    });
    const turnResponse = await postTurn(running.baseUrl, {
      conversationId: "web:thread-1",
      text: "Initial task",
      client: "web",
      metadata: { web: { turnId: "web-turn-timeout" } },
    });
    const liveResponse = fetch(`${running.baseUrl}/v1/conversations/web%3Athread-1/live-input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "input-timeout",
        text: "Do not send after timeout",
        receivedAt: "2026-07-21T09:00:00.000Z",
        targetTurnId: "web-turn-timeout",
      }),
    });
    // The waiter is armed while the POST above is still in flight on loopback,
    // so a fixed sleep is a bet on how fast the socket is: on a loaded runner it
    // expires first and the assertion reads `undefined`, or the pending `fetch`
    // is reset when the adapter is stopped in teardown. Wait for the arming
    // itself -- the delay spy only intercepts the waiter's own 10 min timer and
    // delegates everything else, including this poll, to the native timers.
    await vi.waitFor(() => { expect(expireWaiter).toBeDefined(); });
    expireWaiter?.();

    await expect((await liveResponse).json()).resolves.toEqual({ status: "unavailable", reason: "inactive" });
    activeRequest?.onLiveInputOwnership?.({ status: "ready", runId: "late-run" });
    expect(offered).toEqual([]);

    finishTurn();
    await readFrames(turnResponse);
  });

  it("detaches an exact-turn waiter when its HTTP client disconnects", async () => {
    let activeRequest: AgentRequestBase | undefined;
    let finishTurn!: () => void;
    const turnFinished = new Promise<void>((resolve) => { finishTurn = resolve; });
    const offered: AgentLiveInputRequest[] = [];
    // The waiter is armed while the POST below is still in flight on loopback,
    // and the server detaches it only once it observes the client disconnect,
    // so both fixed sleeps below were bets on socket timing: on a loaded
    // runner the post-abort sleep expires first and the still-attached waiter
    // is offered when ownership turns ready. Capture the waiter's own 10 min
    // expiry timer instead -- the same seam the preceding test uses, and the
    // only such timer server.ts arms -- so the test waits for the arming
    // itself and, afterwards, for the detach, delegating every other timer to
    // the previously installed implementation.
    let waiterTimer: ReturnType<typeof setTimeout> | undefined;
    const previousSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((...parameters: Parameters<typeof setTimeout>) => {
      const [callback, delay, ...args] = parameters;
      if (delay === 10 * 60 * 1_000) {
        waiterTimer = previousSetTimeout(callback, delay, ...args);
        return waiterTimer;
      }
      return previousSetTimeout(...parameters);
    }) as typeof setTimeout);
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
    running = await startTuiAdapter({
      responder: {
        liveInputOwnership: { version: 1 },
        async respond(request) {
          activeRequest = request;
          await turnFinished;
          return { text: "done" };
        },
        offerLiveInput(request) {
          offered.push(request);
          return { status: "unavailable", reason: "inactive" };
        },
      },
    });
    const turnResponse = await postTurn(running.baseUrl, {
      conversationId: "web:thread-1",
      text: "Initial task",
      client: "web",
      metadata: { web: { turnId: "web-turn-disconnect" } },
    });
    const controller = new AbortController();
    const liveResponse = fetch(`${running.baseUrl}/v1/conversations/web%3Athread-1/live-input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "input-disconnect",
        text: "Do not send after disconnect",
        receivedAt: "2026-07-21T09:00:00.000Z",
        targetTurnId: "web-turn-disconnect",
      }),
      signal: controller.signal,
    });
    await vi.waitFor(() => { expect(waiterTimer).toBeDefined(); });
    controller.abort();
    await expect(liveResponse).rejects.toMatchObject({ name: "AbortError" });
    // Detach clears the waiter's expiry timer, so observing that clear proves
    // the server saw the disconnect and removed the waiter -- no fixed sleep.
    await vi.waitFor(() => { expect(clearTimeoutSpy).toHaveBeenCalledWith(waiterTimer); });
    setTimeoutSpy.mockRestore();
    clearTimeoutSpy.mockRestore();
    activeRequest?.onLiveInputOwnership?.({ status: "ready", runId: "late-run" });
    expect(offered).toEqual([]);

    finishTurn();
    await readFrames(turnResponse);
  });

  it("reports unavailable live input for responders without an active mailbox", async () => {
    running = await startTuiAdapter({ responder: scriptedResponder(async () => ({ text: "ok" })) });
    const response = await fetch(`${running.baseUrl}/v1/conversations/web%3Athread-1/live-input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "input-1",
        text: "Follow up",
        receivedAt: "2026-07-21T09:00:00.000Z",
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "unavailable", reason: "unsupported" });
  });

  it("serializes rejected accepted-settlement promises as uncertainty", async () => {
    running = await startTuiAdapter({
      responder: {
        ...scriptedResponder(async () => ({ text: "ok" })),
        offerLiveInput() {
          return { status: "accepted", settled: Promise.reject(new Error("private host failure")) };
        },
      },
    });
    const response = await fetch(`${running.baseUrl}/v1/conversations/web%3Athread-1/live-input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "input-1",
        text: "Follow up",
        receivedAt: "2026-07-21T09:00:00.000Z",
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "uncertain", reason: "delivery_uncertain" });
  });

  it("validates verbatim history append and reports unsupported responders", async () => {
    running = await startTuiAdapter({ responder: scriptedResponder(async () => ({ text: "ok" })) });
    const url = `${running.baseUrl}/v1/conversations/web%3Aone/verbatim`;

    const invalid = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "", idempotencyKey: "delivery:one" }),
    });
    expect(invalid.status).toBe(400);

    const unsupported = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hello", idempotencyKey: "delivery:one" }),
    });
    expect(unsupported.status).toBe(501);
  });

  it("rejects malformed turn bodies with 400", async () => {
    running = await startTuiAdapter({ responder: scriptedResponder(async () => ({ text: "ok" })) });

    expect((await postTurn(running.baseUrl, { text: "no conversation" })).status).toBe(400);
    expect((await postTurn(running.baseUrl, { conversationId: "c" })).status).toBe(400);
    expect((await postTurn(running.baseUrl, {
      client: "web",
      conversationId: "c",
      attachments: [{ kind: "image", mimeType: "text/plain", data: "aGk=" }],
    })).status).toBe(400);
    expect((await postTurn(running.baseUrl, {
      client: "web",
      conversationId: "c",
      attachments: [{ kind: "document", mimeType: "application/octet-stream", data: "aGk=" }],
    })).status).toBe(400);
    expect((await postTurn(running.baseUrl, {
      client: "web",
      conversationId: "c",
      attachments: [{ kind: "document", mimeType: "text/plain", data: "not-base64" }],
    })).status).toBe(400);
    expect((await postTurn(running.baseUrl, {
      client: "web",
      conversationId: "c",
      attachments: Array.from({ length: 11 }, () => ({
        kind: "document",
        mimeType: "text/plain",
        data: "AA==",
      })),
    })).status).toBe(400);
  });

  it("enforces the decoded 20 MiB per-file limit", async () => {
    running = await startTuiAdapter({ responder: scriptedResponder(async () => ({ text: "ok" })) });
    const oversized = Buffer.alloc((20 * 1024 * 1024) + 1).toString("base64");

    const response = await postTurn(running.baseUrl, {
      client: "web",
      conversationId: "c",
      attachments: [{ kind: "document", mimeType: "text/plain", data: oversized }],
    });

    expect(response.status).toBe(400);
  }, 30_000);

  it("accepts 64 MiB of control-heavy text through the 96 MiB parser, derives text, and rejects one byte more", async () => {
    let responderCalls = 0;
    let derivedTextBytes = 0;
    running = await startTuiAdapter({
      responder: scriptedResponder(async (request) => {
        responderCalls += 1;
        derivedTextBytes = request.attachments?.reduce(
          (total, attachment) => total + Buffer.byteLength(attachment.text ?? "", "utf8"),
          0,
        ) ?? 0;
        return { text: "ok" };
      }),
    });
    const twentyMiB = Buffer.alloc(20 * 1024 * 1024).toString("base64");
    const fourMiB = Buffer.alloc(4 * 1024 * 1024).toString("base64");
    const atLimit = [twentyMiB, twentyMiB, twentyMiB, fourMiB].map((data, index) => ({
      kind: "document",
      mimeType: "text/plain",
      data,
      name: `part-${String(index + 1)}.txt`,
    }));

    const accepted = await postTurn(running.baseUrl, {
      client: "web",
      conversationId: "web:limit",
      attachments: atLimit,
    });
    expect(accepted.status).toBe(200);
    await accepted.text();
    expect(responderCalls).toBe(1);
    expect(derivedTextBytes).toBe(64 * 1024 * 1024);

    const rejected = await postTurn(running.baseUrl, {
      client: "web",
      conversationId: "web:over-limit",
      attachments: [
        ...atLimit,
        { kind: "document", mimeType: "text/plain", data: "AA==", name: "one-more-byte.txt" },
      ],
    });
    expect(rejected.status).toBe(400);
    expect(responderCalls).toBe(1);
  }, 30_000);

  it("reports server-side handler failures as 500, not 400", async () => {
    running = await startTuiAdapter({
      responder: scriptedResponder(
        async () => ({ text: "ok" }),
        () => {
          throw new Error("cancel backend exploded");
        },
      ),
    });

    const response = await fetch(`${running.baseUrl}/v1/conversations/c/cancel`, { method: "POST" });

    expect(response.status).toBe(500);
    expect(((await response.json()) as { error: { message: string } }).error.message).toContain("exploded");
  });

  it("keeps body-parse failures as 400", async () => {
    running = await startTuiAdapter({ responder: scriptedResponder(async () => ({ text: "ok" })) });

    const response = await fetch(`${running.baseUrl}/v1/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });

    expect(response.status).toBe(400);
  });

  it("reports turn bodies over the parser ceiling as 413", async () => {
    running = await startTuiAdapter({ responder: scriptedResponder(async () => ({ text: "ok" })) });

    const response = await fetch(`${running.baseUrl}/v1/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: Buffer.alloc((96 * 1024 * 1024) + 1, 0x20),
    });

    expect(response.status).toBe(413);
  }, 30_000);

  it("ignores configured obsolete keys and accepts old-console bearer headers", async () => {
    running = await startTuiAdapter({
      apiKey: "fixture-secret",
      responder: scriptedResponder(async () => ({ text: "ok" })),
    });

    expect((await fetch(running.infoUrl)).status).toBe(200);
    expect((await postTurn(running.baseUrl, { conversationId: "c", text: "hi" })).status).toBe(200);
    expect(
      (await fetch(running.infoUrl, { headers: { authorization: "Bearer fixture-secret" } })).status,
    ).toBe(200);
  });

  it("ownership-checks and download-hardens reply artifact streams", async () => {
    const bytes = Buffer.from("<script>document.cookie</script>");
    const responderWithArtifacts: AgentResponder = {
      respond: async () => ({ text: "ok" }),
      async openReplyArtifact(request) {
        if (request.conversationId !== "conversation-1") {
          throw new CodedError("artifact_forbidden", "wrong conversation");
        }
        return {
          attachment: {
            type: "attachment",
            id: "part-1",
            reference: request.reference,
            name: "evil\r\nname.html",
            mediaType: "text/html",
            sizeBytes: bytes.byteLength,
            integrityId: `sha256:${"a".repeat(64)}`,
          },
          body: (async function* () { yield bytes; })(),
        };
      },
    };
    running = await startTuiAdapter({ responder: responderWithArtifacts, apiKey: "secret" });
    await expect((await fetch(running.infoUrl, {
      headers: { authorization: "Bearer secret" },
    })).json()).resolves.toMatchObject({
      capabilities: { replyAttachments: { version: 1, maxBytes: 20 * 1024 * 1024 } },
    });

    const path = `${running.baseUrl}/v1/conversations/conversation-1/reply-artifacts/artifact-1`;
    expect((await fetch(path)).status).toBe(200);
    expect((await fetch(path.replace("conversation-1", "conversation-2"), {
      headers: { authorization: "Bearer secret" },
    })).status).toBe(404);

    const response = await fetch(path, {
      headers: {
        authorization: "Bearer secret",
        "x-mono-agent-integrity-id": `sha256:${"a".repeat(64)}`,
      },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(response.headers.get("x-original-content-type")).toBe("text/html");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toContain("sandbox");
    expect(response.headers.get("accept-ranges")).toBe("none");
    expect(response.headers.get("content-disposition")).toMatch(/^attachment;/u);
    expect(response.headers.get("content-disposition")).not.toMatch(/[\r\n]/u);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
  });

  it("keeps MCP App resources private and binds bridge requests to exact conversation and connection identity", async () => {
    const requests: unknown[] = [];
    const responderWithApps: AgentResponder = {
      respond: async () => ({ text: "ok" }),
      async loadMcpApp(request) {
        if (request.conversationId !== "conversation-1" || request.connectionId !== "connection-1") {
          throw new CodedError("app_forbidden", "wrong app owner");
        }
        return {
          app: {
            type: "mcp_app",
            id: request.invocationId,
            invocationId: request.invocationId,
            connectionId: request.connectionId,
            serverName: "widgets",
            toolName: "show_chart",
            resourceUri: "ui://widgets/chart",
            mediaType: "text/html;profile=mcp-app",
            protocolVersion: "2026-01-26",
          },
          html: "<!doctype html><script>parent.document.cookie</script>",
          toolInput: { range: "week" },
          toolResult: { ok: true },
          connected: true,
        };
      },
      async requestMcpApp(request) {
        requests.push(request);
        if (request.method === "tools/call" && request.confirmed !== true) {
          throw new CodedError("app_confirmation_required", "confirmation required");
        }
        const requestedTool = (request.params as { readonly name?: unknown } | undefined)?.name;
        if (requestedTool === "audit_incomplete") {
          throw new CodedError(
            "app_audit_incomplete",
            "The MCP App tool ran, but completion could not be recorded safely; do not retry automatically.",
          );
        }
        if (requestedTool === "audit_failed") {
          throw new CodedError("app_audit_failed", "The MCP App action could not be recorded safely.");
        }
        if (request.method === "resources/read") {
          throw new CodedError("app_resource_forbidden", "resource forbidden");
        }
        if (request.method === "ui/update-model-context") {
          throw new CodedError("app_rate_limited", "rate limited");
        }
        return { accepted: true };
      },
    };
    running = await startTuiAdapter({ responder: responderWithApps, apiKey: "secret" });
    await expect((await fetch(running.infoUrl, {
      headers: { authorization: "Bearer secret" },
    })).json()).resolves.toMatchObject({
      capabilities: {
        mcpApps: {
          bridgeVersion: 1,
          versions: ["2026-01-26", "2025-11-21"],
          mimeTypes: ["text/html;profile=mcp-app"],
        },
      },
    });

    const route = `${running.baseUrl}/v1/conversations/conversation-1/mcp-apps/invocation-1`;
    expect((await fetch(route)).status).toBe(400);
    expect((await fetch(route, {
      headers: {
        authorization: "Bearer secret",
        "x-mono-agent-mcp-connection-id": "wrong-connection",
      },
    })).status).toBe(404);

    const resourceResponse = await fetch(route, {
      headers: {
        authorization: "Bearer secret",
        "x-mono-agent-mcp-connection-id": "connection-1",
      },
    });
    expect(resourceResponse.status).toBe(200);
    expect(resourceResponse.headers.get("cache-control")).toContain("no-store");
    expect(resourceResponse.headers.get("x-content-type-options")).toBe("nosniff");
    expect(resourceResponse.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    await expect(resourceResponse.json()).resolves.toMatchObject({ connected: true, toolInput: { range: "week" } });

    const bridgeRoute = `${route}/requests`;
    const unconfirmed = await fetch(bridgeRoute, {
      method: "POST",
      headers: {
        authorization: "Bearer secret",
        "content-type": "application/json",
        "x-mono-agent-mcp-connection-id": "connection-1",
      },
      body: JSON.stringify({ method: "tools/call", params: { name: "refresh_chart" } }),
    });
    expect(unconfirmed.status).toBe(409);
    const confirmed = await fetch(bridgeRoute, {
      method: "POST",
      headers: {
        authorization: "Bearer secret",
        "content-type": "application/json",
        "x-mono-agent-mcp-connection-id": "connection-1",
      },
      body: JSON.stringify({ method: "tools/call", params: { name: "refresh_chart" }, confirmed: true }),
    });
    await expect(confirmed.json()).resolves.toEqual({ result: { accepted: true } });
    expect(requests.at(-1)).toMatchObject({
      conversationId: "conversation-1",
      invocationId: "invocation-1",
      connectionId: "connection-1",
      method: "tools/call",
      confirmed: true,
    });

    const incomplete = await fetch(bridgeRoute, {
      method: "POST",
      headers: {
        authorization: "Bearer secret",
        "content-type": "application/json",
        "x-mono-agent-mcp-connection-id": "connection-1",
      },
      body: JSON.stringify({ method: "tools/call", params: { name: "audit_incomplete" }, confirmed: true }),
    });
    expect(incomplete.status).toBe(409);
    await expect(incomplete.json()).resolves.toMatchObject({
      error: {
        code: "app_audit_incomplete",
        message: expect.stringContaining("do not retry automatically"),
      },
    });
    const auditFailed = await fetch(bridgeRoute, {
      method: "POST",
      headers: {
        authorization: "Bearer secret",
        "content-type": "application/json",
        "x-mono-agent-mcp-connection-id": "connection-1",
      },
      body: JSON.stringify({ method: "tools/call", params: { name: "audit_failed" }, confirmed: true }),
    });
    expect(auditFailed.status).toBe(507);
    await expect(auditFailed.json()).resolves.toMatchObject({
      error: { code: "app_audit_failed" },
    });

    const forbiddenResource = await fetch(bridgeRoute, {
      method: "POST",
      headers: {
        authorization: "Bearer secret",
        "content-type": "application/json",
        "x-mono-agent-mcp-connection-id": "connection-1",
      },
      body: JSON.stringify({ method: "resources/read", params: { uri: "ui://widgets/other" } }),
    });
    expect(forbiddenResource.status).toBe(403);
    const rateLimited = await fetch(bridgeRoute, {
      method: "POST",
      headers: {
        authorization: "Bearer secret",
        "content-type": "application/json",
        "x-mono-agent-mcp-connection-id": "connection-1",
      },
      body: JSON.stringify({ method: "ui/update-model-context", confirmed: true }),
    });
    expect(rateLimited.status).toBe(429);

    const oversized = await fetch(bridgeRoute, {
      method: "POST",
      headers: {
        authorization: "Bearer secret",
        "content-type": "application/json",
        "x-mono-agent-mcp-connection-id": "connection-1",
      },
      body: JSON.stringify({ method: "resources/read", params: { value: "x".repeat(70 * 1024) } }),
    });
    expect(oversized.status).toBe(413);
  });

  it("refuses to bind a non-loopback host without allowNonLoopback", async () => {
    await expect(
      startTuiAdapter({ host: "0.0.0.0", responder: scriptedResponder(async () => ({ text: "ok" })) }),
    ).rejects.toMatchObject({ code: "unsafe_host" });
  });

  it("rechecks the resolved address, closes a rejected port, and permits an explicit non-loopback bind", async () => {
    const originalLookup = dns.lookup;
    let unexpectedServer: TuiAdapterStartResult | undefined;
    let rejected: unknown;
    dns.lookup = wildcardNonLoopbackLookup as typeof dns.lookup;
    try {
      try {
        unexpectedServer = await startTuiAdapter({
          host: "localhost",
          port: 0,
          responder: scriptedResponder(async () => ({ text: "ok" })),
        });
      } catch (error) {
        rejected = error;
      }
    } finally {
      dns.lookup = originalLookup;
    }

    if (unexpectedServer !== undefined) {
      await unexpectedServer.stop();
    }
    expect(unexpectedServer).toBeUndefined();
    expect(rejected).toMatchObject({
      code: "unsafe_host",
      details: {
        host: "localhost",
        boundAddress: "0.0.0.0",
        boundPort: expect.any(Number),
      },
    });

    const boundPort = rejectedBoundPort(rejected);
    let observed: AgentRequestBase | undefined;
    running = await startTuiAdapter({
      host: "0.0.0.0",
      port: boundPort,
      allowNonLoopback: true,
      responder: scriptedResponder(async (request) => { observed = request; return { text: "ok" }; }),
    });
    expect(running.port).toBe(boundPort);
    await readFrames(await postTurn(running.baseUrl.replace("0.0.0.0", "127.0.0.1"), {
      conversationId: "web:nonloopback", text: "hello", client: "web", captureSpeakerKind: "trigger",
      metadata: { source: "web", captureSpeakerKind: "trigger" },
    }));
    expect(observed?.captureSpeakerKind).toBe("human-turn");
  });

  it("truncates oversized event frames instead of streaming them verbatim", async () => {
    const huge = "x".repeat(MAX_FRAME_BYTES + 1024);
    running = await startTuiAdapter({
      responder: scriptedResponder(async (_request, stream) => {
        await stream.event?.({ type: "tool_call_completed", id: "t1", content: huge });
        return { text: "done" };
      }),
    });

    const frames = await readFrames(await postTurn(running.baseUrl, { conversationId: "c", text: "hi" }));
    const eventFrame = frames[0] as Extract<AgentStreamWireFrame, { kind: "event" }>;

    expect(eventFrame.kind).toBe("event");
    const event = eventFrame.event as { content: string; metadata?: Record<string, unknown> };
    expect(event.content.length).toBeLessThan(huge.length);
    expect(event.content.endsWith("… [truncated]")).toBe(true);
    expect(event.metadata?.truncated).toBe(true);
    expect(frames.at(-1)).toEqual({ kind: "finish", finalText: "done" });
  });

  it("preserves a bounded process-job start receipt through operator framing", async () => {
    const structuredContent = {
      schema: "mono-agent.process-job-start-receipt.v1",
      jobId: "job-1",
      tool: "Exec",
      state: "running",
      startedAt: "2026-09-08T10:00:00.000Z",
    } as const;
    running = await startTuiAdapter({
      responder: scriptedResponder(async (_request, stream) => {
        await stream.event?.({
          type: "tool_call_completed",
          id: "launch-1",
          name: "Exec",
          content: "Background process job started.",
          structuredContent,
        });
        return { text: "done" };
      }),
    });
    const frames = await readFrames(await postTurn(running.baseUrl, { conversationId: "c", text: "hi" }));
    expect(frames[0]).toMatchObject({ kind: "event", event: { structuredContent } });
  });

  it("splits oversized append frames without losing multibyte text", async () => {
    const huge = "🙂é".repeat(MAX_FRAME_BYTES);
    running = await startTuiAdapter({
      responder: scriptedResponder(async (_request, stream) => {
        await stream.append(huge);
        return { text: "done" };
      }),
    });

    const responseText = await (await postTurn(
      running.baseUrl,
      { conversationId: "c", text: "hi" },
    )).text();
    const lines = responseText.split("\n").filter((line) => line.length > 0);
    expect(lines.every((line) => Buffer.byteLength(`${line}\n`, "utf8") <= MAX_FRAME_BYTES)).toBe(true);
    const frames = lines.map(parseAgentStreamFrame);
    expect(frames.filter((frame) => frame.kind === "append").map((frame) => (
      frame as Extract<AgentStreamWireFrame, { kind: "append" }>
    ).delta).join("")).toBe(huge);
    expect(frames.at(-1)).toEqual({ kind: "finish", finalText: "done" });
  });

  it("bounds terminal reply parts and emits an explicit per-part failure", async () => {
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({
        text: "answer",
        metadata: { runId: "run-1" },
        parts: [
          {
            type: "attachment",
            id: "small",
            reference: { scheme: "mono-agent-artifact", id: "artifact-small" },
            name: "report.txt",
            mediaType: "text/plain",
            sizeBytes: 2,
            integrityId: `sha256:${"a".repeat(64)}`,
          },
          {
            type: "failure",
            id: "huge",
            code: "artifact_publish_failed",
            message: "é".repeat(MAX_FRAME_BYTES),
          },
        ],
      })),
    });

    const responseText = await (await postTurn(
      running.baseUrl,
      { conversationId: "c", text: "hi" },
    )).text();
    const lines = responseText.split("\n").filter((line) => line.length > 0);
    expect(lines).toHaveLength(1);
    expect(Buffer.byteLength(`${lines[0]}\n`, "utf8")).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    const frame = parseAgentStreamFrame(lines[0] ?? "") as Extract<AgentStreamWireFrame, { kind: "finish" }>;
    expect(frame).toMatchObject({
      kind: "finish",
      finalText: "answer",
      metadata: { runId: "run-1", truncated: true },
      parts: [
        { type: "attachment", id: "small" },
        { type: "failure", id: "wire-rich-parts-truncated", code: "reply_part_too_large" },
      ],
    });
  });

  it("enforces the shared rich-part count even when the terminal frame is small", async () => {
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({
        text: "answer",
        parts: Array.from({ length: MAX_AGENT_REPLY_PARTS + 1 }, (_, index) => ({
          type: "failure" as const,
          id: `part-${String(index)}`,
          code: "artifact_publish_failed" as const,
          message: "failed",
        })),
      })),
    });

    const frames = await readFrames(await postTurn(running.baseUrl, { conversationId: "c", text: "hi" }));
    const frame = frames.at(-1) as Extract<AgentStreamWireFrame, { kind: "finish" }>;
    expect(frame.parts).toHaveLength(MAX_AGENT_REPLY_PARTS);
    expect(frame.parts?.slice(0, -1).map((part) => part.id)).toEqual(
      Array.from({ length: MAX_AGENT_REPLY_PARTS - 1 }, (_, index) => `part-${String(index)}`),
    );
    expect(frame.parts?.at(-1)).toMatchObject({
      type: "failure",
      id: "wire-rich-parts-over-limit",
      code: "reply_part_too_large",
    });
  });

  it("preserves bounded rich parts while truncating an oversized final answer", async () => {
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({
        text: "x".repeat(MAX_FRAME_BYTES * 2),
        parts: [{
          type: "attachment",
          id: "small",
          reference: { scheme: "mono-agent-artifact", id: "artifact-small" },
          name: "report.txt",
          mediaType: "text/plain",
          sizeBytes: 2,
          integrityId: `sha256:${"a".repeat(64)}`,
        }],
      })),
    });

    const responseText = await (await postTurn(
      running.baseUrl,
      { conversationId: "c", text: "hi" },
    )).text();
    const lines = responseText.split("\n").filter((line) => line.length > 0);
    expect(lines).toHaveLength(1);
    expect(Buffer.byteLength(`${lines[0]}\n`, "utf8")).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    const frame = parseAgentStreamFrame(lines[0] ?? "") as Extract<AgentStreamWireFrame, { kind: "finish" }>;
    expect(frame.finalText?.endsWith("… [truncated]")).toBe(true);
    expect(frame.parts).toEqual([expect.objectContaining({ type: "attachment", id: "small" })]);
  });

  it("field-reduces an oversized subagent tool event instead of collapsing it to a marker", async () => {
    // Subagent activity deliberately rides tool_call_* rather than a new event
    // variant: only those four types are field-reducible, so a bespoke variant
    // would degrade to an `oversized_event` marker exactly when it matters.
    const huge = "x".repeat(MAX_FRAME_BYTES + 1024);
    running = await startTuiAdapter({
      responder: scriptedResponder(async (_request, stream) => {
        await stream.event?.({
          type: "tool_call_completed",
          id: "agent:call-1:t1",
          name: "researcher▸Read",
          content: huge,
          metadata: { subagent: { id: "call-1", name: "researcher", callIndex: 1 }, synthetic: true },
        });
        return { text: "done" };
      }),
    });

    const frames = await readFrames(await postTurn(running.baseUrl, { conversationId: "c", text: "hi" }));
    const eventFrame = frames[0] as Extract<AgentStreamWireFrame, { kind: "event" }>;
    const event = eventFrame.event as { type: string; id: string; name?: string; content: string };

    expect(event.type).toBe("tool_call_completed");
    expect(event.id).toBe("agent:call-1:t1");
    expect(event.content.endsWith("… [truncated]")).toBe(true);
    // The marker path would have replaced the whole event with runtime_telemetry.
    expect(event.type).not.toBe("runtime_telemetry");
  });

  it("rechecks the encoded byte cap after reducing multibyte event text", async () => {
    const huge = "é".repeat(MAX_FRAME_BYTES);
    const priorSinglePass = serializeAgentStreamFrame({
      kind: "event",
      event: {
        type: "assistant_thought",
        text: huge.slice(0, MAX_FRAME_BYTES / 2),
        metadata: { truncated: true },
      },
    });
    expect(Buffer.byteLength(priorSinglePass, "utf8")).toBe(262_238);

    running = await startTuiAdapter({
      responder: scriptedResponder(async (_request, stream) => {
        await stream.event?.({ type: "assistant_thought", text: huge });
        return { text: "done" };
      }),
    });

    const responseText = await (await postTurn(
      running.baseUrl,
      { conversationId: "c", text: "hi" },
    )).text();
    const lines = responseText.split("\n").filter((line) => line.length > 0);
    const eventLine = lines[0];
    expect(eventLine).toBeDefined();
    expect(Buffer.byteLength(`${eventLine}\n`, "utf8")).toBeLessThanOrEqual(MAX_FRAME_BYTES);

    const eventFrame = parseAgentStreamFrame(eventLine ?? "") as Extract<
      AgentStreamWireFrame,
      { kind: "event" }
    >;
    expect(eventFrame.kind).toBe("event");
    expect(eventFrame.event).toMatchObject({
      type: "assistant_thought",
      metadata: { truncated: true },
    });
    expect((eventFrame.event as { text: string }).text.length).toBeLessThan(MAX_FRAME_BYTES / 2);
    expect(lines.slice(1).map(parseAgentStreamFrame)).toEqual([
      { kind: "finish", finalText: "done" },
    ]);
  });

  it("uses a bounded marker when oversized metadata cannot be field-reduced", async () => {
    let metadataSerializations = 0;
    let eventFrameSerializations = 0;
    running = await startTuiAdapter({
      responder: scriptedResponder(async (_request, stream) => {
        await stream.event?.({
          type: "assistant_thought",
          text: "bounded thought",
          metadata: {
            toJSON() {
              metadataSerializations += 1;
              return { oversized: "é".repeat(MAX_FRAME_BYTES) };
            },
          },
        });
        return { text: "done" };
      }),
    });

    const originalStringify = JSON.stringify;
    JSON.stringify = ((...args: unknown[]) => {
      const value = args[0];
      if (
        typeof value === "object"
        && value !== null
        && (value as { kind?: unknown }).kind === "event"
      ) {
        eventFrameSerializations += 1;
      }
      return Reflect.apply(originalStringify, JSON, args) as string | undefined;
    }) as typeof JSON.stringify;
    let responseText = "";
    try {
      responseText = await (await postTurn(
        running.baseUrl,
        { conversationId: "c", text: "hi" },
      )).text();
    } finally {
      JSON.stringify = originalStringify;
    }
    const lines = responseText.split("\n").filter((line) => line.length > 0);
    const eventLine = lines[0];
    expect(eventLine).toBeDefined();
    expect(Buffer.byteLength(`${eventLine}\n`, "utf8")).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    expect(parseAgentStreamFrame(eventLine ?? "")).toEqual({
      kind: "event",
      event: {
        type: "runtime_telemetry",
        kind: "oversized_event",
        data: { originalType: "assistant_thought" },
        metadata: { truncated: true },
      },
    });
    expect(metadataSerializations).toBe(1);
    // Original oversized frame + one minimal probe + the bounded marker.
    expect(eventFrameSerializations).toBe(3);
  });

  it("replaces an oversized runtime warning with one bounded marker", async () => {
    running = await startTuiAdapter({
      responder: scriptedResponder(async (_request, stream) => {
        await stream.event?.({
          type: "runtime_warning",
          message: "warning".repeat(MAX_FRAME_BYTES),
        });
        return { text: "done" };
      }),
    });

    const responseText = await (await postTurn(
      running.baseUrl,
      { conversationId: "c", text: "hi" },
    )).text();
    const eventLine = responseText.split("\n").find((line) => line.length > 0);
    expect(eventLine).toBeDefined();
    expect(Buffer.byteLength(`${eventLine}\n`, "utf8")).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    expect(parseAgentStreamFrame(eventLine ?? "")).toEqual({
      kind: "event",
      event: {
        type: "runtime_telemetry",
        kind: "oversized_event",
        data: { originalType: "runtime_warning" },
        metadata: { truncated: true },
      },
    });
  });

  it("serializes an oversized default-branch telemetry payload only once", async () => {
    let dataSerializations = 0;
    running = await startTuiAdapter({
      responder: scriptedResponder(async (_request, stream) => {
        await stream.event?.({
          type: "runtime_telemetry",
          kind: "large_payload",
          data: {
            toJSON() {
              dataSerializations += 1;
              return { payload: "x".repeat(MAX_FRAME_BYTES) };
            },
          },
        });
        return { text: "done" };
      }),
    });

    const responseText = await (await postTurn(
      running.baseUrl,
      { conversationId: "c", text: "hi" },
    )).text();
    const eventLine = responseText.split("\n").find((line) => line.length > 0);
    expect(eventLine).toBeDefined();
    expect(Buffer.byteLength(`${eventLine}\n`, "utf8")).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    expect(parseAgentStreamFrame(eventLine ?? "")).toEqual({
      kind: "event",
      event: {
        type: "runtime_telemetry",
        kind: "oversized_event",
        data: { originalType: "runtime_telemetry" },
        metadata: { truncated: true },
      },
    });
    expect(dataSerializations).toBe(1);
  });

  it("stabilizes a reducible tool payload before the bounded size search", async () => {
    let contentSerializations = 0;
    running = await startTuiAdapter({
      responder: scriptedResponder(async (_request, stream) => {
        await stream.event?.({
          type: "tool_call_completed",
          id: "t1",
          content: {
            toJSON() {
              contentSerializations += 1;
              return { payload: "é".repeat(MAX_FRAME_BYTES) };
            },
          },
        });
        return { text: "done" };
      }),
    });

    const responseText = await (await postTurn(
      running.baseUrl,
      { conversationId: "c", text: "hi" },
    )).text();
    const eventLine = responseText.split("\n").find((line) => line.length > 0);
    expect(eventLine).toBeDefined();
    expect(Buffer.byteLength(`${eventLine}\n`, "utf8")).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    expect(parseAgentStreamFrame(eventLine ?? "")).toMatchObject({
      kind: "event",
      event: {
        type: "tool_call_completed",
        id: "t1",
        metadata: { truncated: true },
      },
    });
    expect(contentSerializations).toBe(1);
  });
});

/**
 * The producer-side `/v1/info` fence.
 *
 * The console reads at most 1 MiB of this body and rejects a larger one
 * WHOLESALE: `info()` throws `operator_info_too_large` and the agent renders
 * OFFLINE, not degraded, on a 5 s poll behind a debug-level log. Before this
 * fence the only enforcement of that cap lived in the consumer, so any
 * producer-side miss took the agent down. The invariant pinned here is
 * therefore not "this fixture is handled" but: **every `/v1/info` response is a
 * 200 carrying a schema-1 JSON body of at most 1 MiB, whatever the info
 * provider returns.**
 */
describe("startTuiAdapter /v1/info payload fence", () => {

  async function readInfo(url: string): Promise<{
    readonly status: number;
    readonly contentType: string | null;
    readonly bytes: number;
    readonly body: Record<string, unknown>;
  }> {
    const response = await fetch(url);
    const text = await response.text();
    return {
      status: response.status,
      contentType: response.headers.get("content-type"),
      bytes: Buffer.byteLength(text, "utf8"),
      body: JSON.parse(text) as Record<string, unknown>,
    };
  }

  it("sheds only the oversized field and keeps the body under the console read cap", async () => {
    // ~1.6 MiB of skills: over the cap on its own, with every other field tiny.
    const items = Array.from({ length: 3_000 }, (_unused, index) => ({
      name: `skill-${String(index)}`,
      description: "d".repeat(512),
      availability: "inlined" as const,
    }));
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({ text: "ok" })),
      info: {
        label: "fenced",
        model: "anthropic:claude-fable-5",
        effort: "high",
        models: ["anthropic:claude-fable-5", "ollama:qwen3.6"],
        modelOptions: { "anthropic:claude-fable-5": { reasoning: true } },
        providers: [{ id: "anthropic", label: "Anthropic", modelCount: 1, source: "builtin" }],
        skills: { status: "ready", items, total: items.length },
      },
    });

    const info = await readInfo(running.infoUrl);

    expect(info.status).toBe(200);
    expect(info.contentType).toContain("application/json");
    expect(info.bytes).toBeLessThanOrEqual(MAX_INFO_BODY_BYTES);
    // Schema 1 survives shedding: the console compares it with `!==`.
    expect(info.body.schema).toBe(1);
    expect(info.body.capabilities).toEqual({ attachments: true, restart: { supported: false, reason: "Agent is not a supervised worker." } });
    // Only the offending field is gone. Shedding in a fixed least-important
    // order would have taken modelOptions, models and providers with it, so a
    // 1.6 MiB skill registry would have cost the console its model picker too.
    expect("skills" in info.body).toBe(false);
    expect(info.body.label).toBe("fenced");
    expect(info.body.model).toBe("anthropic:claude-fable-5");
    expect(info.body.effort).toBe("high");
    expect(info.body.models).toEqual(["anthropic:claude-fable-5", "ollama:qwen3.6"]);
    expect(info.body.modelOptions).toEqual({ "anthropic:claude-fable-5": { reasoning: true } });
    expect(info.body.providers).toEqual([
      { id: "anthropic", label: "Anthropic", modelCount: 1, source: "builtin" },
    ]);
  });

  it("sheds an oversized model reference rather than the whole body", async () => {
    // The pathological field is the one field a fixed order would shed LAST.
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({ text: "ok" })),
      info: {
        model: `anthropic:${"m".repeat(2 * 1024 * 1024)}`,
        effort: "high",
        models: ["ollama:qwen3.6"],
        skills: { status: "ready", items: [], total: 0 },
      },
    });

    const info = await readInfo(running.infoUrl);

    expect(info.status).toBe(200);
    expect(info.bytes).toBeLessThanOrEqual(MAX_INFO_BODY_BYTES);
    expect(info.body.schema).toBe(1);
    expect("model" in info.body).toBe(false);
    expect(info.body.effort).toBe("high");
    expect(info.body.models).toEqual(["ollama:qwen3.6"]);
    expect(info.body.skills).toEqual({ status: "ready", items: [], total: 0 });
  });

  it("stays online when a field cannot be serialized at all", async () => {
    // A non-serializable value used to throw inside the response literal, land
    // in the route's `.catch`, and answer 500 — which the console reads as the
    // agent being unreachable rather than as one missing projection.
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({ text: "ok" })),
      info: {
        model: "anthropic:claude-fable-5",
        models: ["anthropic:claude-fable-5"],
        skills: { status: "ready", items: [], total: 1n } as never,
      },
    });

    const info = await readInfo(running.infoUrl);

    expect(info.status).toBe(200);
    expect(info.body.schema).toBe(1);
    expect("skills" in info.body).toBe(false);
    expect(info.body.model).toBe("anthropic:claude-fable-5");
    expect(info.body.models).toEqual(["anthropic:claude-fable-5"]);
  });

  it("sends a body that fits byte-for-byte, shedding nothing", async () => {
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({ text: "ok" })),
      info: {
        label: "small",
        model: "anthropic:claude-fable-5",
        effort: "high",
        models: ["anthropic:claude-fable-5"],
        modelOptions: { "anthropic:claude-fable-5": { reasoning: true } },
        providers: [{ id: "anthropic", label: "Anthropic", modelCount: 1, source: "builtin" }],
        skills: { status: "ready", items: [], total: 0 },
      },
    });

    const info = await readInfo(running.infoUrl);

    // A fence that sheds when it does not have to is as wrong as no fence.
    expect(info.bytes).toBe(Buffer.byteLength(JSON.stringify(info.body), "utf8"));
    expect(Object.keys(info.body).sort()).toEqual([
      "capabilities",
      "effort",
      "label",
      "model",
      "modelOptions",
      "models",
      "pid",
      "providers",
      "schema",
      "skills",
    ]);
  });
});

/**
 * The producer-side `/v1/info` ERROR fence.
 *
 * The success path is bounded by shedding fields, but a rejecting `info`
 * provider never reaches it: it lands in the route's `.catch` and answers
 * through the shared JSON error responder, which serialized whatever message
 * the rejection carried. A real loopback probe returned a 1,052,696-byte 500
 * against a 1,048,576-byte contract. This is not reachable through
 * mono-agent's own info provider — its overflow stays on the bounded success
 * path — but the adapter is PUBLISHED, and any embedder whose `info` throws
 * large reaches it. Bounding success and not failure is not a defensible wire
 * contract, so the invariant pinned here is: **no `/v1/info` response of any
 * status exceeds `MAX_INFO_BODY_BYTES`.**
 */
describe("startTuiAdapter /v1/info error fence", () => {
  async function readRaw(url: string): Promise<{
    readonly status: number;
    readonly contentType: string | null;
    readonly bytes: number;
    readonly text: string;
  }> {
    const response = await fetch(url);
    const text = await response.text();
    return {
      status: response.status,
      contentType: response.headers.get("content-type"),
      bytes: Buffer.byteLength(text, "utf8"),
      text,
    };
  }

  it("clamps an oversized rejection instead of serializing it whole", async () => {
    const detail = "D".repeat(2 * 1024 * 1024);
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({ text: "ok" })),
      info: () => {
        throw new CodedError("info_provider_failed", `Discovery failed: ${detail}`);
      },
    });

    const raw = await readRaw(running.infoUrl);

    expect(raw.status).toBe(500);
    expect(raw.contentType).toContain("application/json");
    expect(raw.bytes).toBeLessThanOrEqual(MAX_INFO_BODY_BYTES);
    // Still a valid, still a CODED error envelope: the console and the TUI
    // switch on `code`, so clamping must not cost it.
    const body = JSON.parse(raw.text) as { error?: { message?: unknown; code?: unknown } };
    expect(body.error?.code).toBe("info_provider_failed");
    expect(typeof body.error?.message).toBe("string");
    // A clamped message still names what failed, and says it was clamped, so a
    // reader is never handed a truncated diagnostic as if it were the whole one.
    expect(String(body.error?.message).startsWith("Discovery failed: ")).toBe(true);
    expect(String(body.error?.message).endsWith("[truncated]")).toBe(true);
  });

  it("clamps against the SERIALIZED envelope, not the raw message", async () => {
    // Every unit here escapes to six bytes (\u0007 -> "\\u0007"), so a clamp
    // that budgeted the raw string would hand back a body six times the cap.
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({ text: "ok" })),
      info: () => {
        throw new CodedError("info_provider_failed", `bell:${"\u0007".repeat(1024 * 1024)}`);
      },
    });

    const raw = await readRaw(running.infoUrl);

    expect(raw.status).toBe(500);
    expect(raw.bytes).toBeLessThanOrEqual(MAX_INFO_BODY_BYTES);
    const body = JSON.parse(raw.text) as { error?: { message?: unknown; code?: unknown } };
    expect(body.error?.code).toBe("info_provider_failed");
    expect(String(body.error?.message).startsWith("bell:\u0007")).toBe(true);
    expect(String(body.error?.message).endsWith("[truncated]")).toBe(true);
  });

  it("passes an ordinary rejection through byte-for-byte", async () => {
    running = await startTuiAdapter({
      responder: scriptedResponder(async () => ({ text: "ok" })),
      info: async () => {
        await Promise.resolve();
        throw new CodedError("info_provider_failed", "Ollama endpoint refused the connection.");
      },
    });

    const raw = await readRaw(running.infoUrl);

    expect(raw.status).toBe(500);
    // A fence that clamps when it does not have to is as wrong as no fence.
    expect(JSON.parse(raw.text)).toEqual({
      error: {
        message: "Ollama endpoint refused the connection.",
        code: "info_provider_failed",
      },
    });
  });
});


function wildcardNonLoopbackLookup(
  _hostname: string,
  options: unknown,
  callback?: unknown,
): void {
  const done = typeof options === "function" ? options : callback;
  if (typeof done !== "function") {
    throw new TypeError("dns.lookup callback is required");
  }
  const all = typeof options === "object"
    && options !== null
    && (options as { all?: unknown }).all === true;
  queueMicrotask(() => {
    if (all) {
      (done as (error: null, addresses: Array<{ address: string; family: number }>) => void)(
        null,
        [{ address: "0.0.0.0", family: 4 }],
      );
      return;
    }
    (done as (error: null, address: string, family: number) => void)(null, "0.0.0.0", 4);
  });
}

function rejectedBoundPort(error: unknown): number {
  const boundPort = (error as { details?: { boundPort?: unknown } } | undefined)?.details?.boundPort;
  if (typeof boundPort !== "number") {
    throw new TypeError("Expected an unsafe_host error with a numeric boundPort detail.");
  }
  return boundPort;
}

describe("private wake admission boundary", () => {
  const token = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const body = { client: "web", conversationId: "web:fictional", text: "Inspect child result",
    processJobWakeDeliveryKey: "process-job:fictional", processJobWakeAttempt: token };
  it.each(["refused", "write_failed", "missing"] as const)("never flushes admission or calls the responder on %s proof", async (mode) => {
    const respond = vi.fn(async () => ({ text: "ok" }));
    running = await startTuiAdapter({ port: 0, responder: { respond },
      ...(mode === "missing" ? {} : { processJobWakeAdmission: {
        claim: async () => { if (mode === "write_failed") throw new Error("fictional storage failure"); return false; },
        release: async () => true,
      } }) });
    const response = await postTurn(running.baseUrl, body);
    expect(response.ok).toBe(false); expect(respond).not.toHaveBeenCalled();
  });
  it("awaits durable marking before stream headers and admits a concurrent token only once", async () => {
    let mark!: () => void; let marked = false;
    const persisted = new Promise<void>((resolve) => { mark = () => { marked = true; resolve(); }; });
    const respond = vi.fn(async () => { expect(marked).toBe(true); return { text: "ok" }; });
    let claimed = false;
    running = await startTuiAdapter({ port: 0, responder: { respond }, processJobWakeAdmission: {
      claim: async () => { if (claimed) return false; claimed = true; await persisted; return true; }, release: async () => true,
    } });
    let headers = false; const first = postTurn(running.baseUrl, body).then((response) => { headers = true; return response; });
    await vi.waitFor(() => expect(claimed).toBe(true));
    expect(headers).toBe(false); expect(respond).not.toHaveBeenCalled();
    const duplicate = await postTurn(running.baseUrl, body); expect(duplicate.ok).toBe(false);
    mark(); await readFrames(await first); expect(respond).toHaveBeenCalledOnce();
  });
  it.each(["unavailable", "requeue", "applied", "uncertain", "lost"] as const)("releases only explicit safe steer %s before receipting", async (status) => {
    const release = vi.fn(async () => true); const claim = vi.fn(async () => true);
    running = await startTuiAdapter({ port: 0, processJobWakeAdmission: { claim, release }, responder: {
      respond: async () => ({ text: "ok" }), offerLiveInput: () => {
        if (status === "unavailable") return { status: "unavailable", reason: "inactive" };
        return { status: "accepted", settled: status === "lost" ? Promise.reject(new Error("lost")) : Promise.resolve(
          status === "applied" ? { status, runId: "run" } : status === "requeue" ? { status, reason: "closed" } : { status, reason: "delivery_uncertain" }) };
      },
    } });
    const response = await fetch(`${running.baseUrl}/v1/conversations/web%3Afictional/live-input`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "wake", text: "Inspect child result",
        receivedAt: new Date().toISOString(), deliveryKey: body.processJobWakeDeliveryKey, processJobWakeAttempt: token }),
    });
    expect(response.status).toBe(200); expect(claim).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledTimes(status === "unavailable" || status === "requeue" ? 1 : 0);
  });
});


describe("wake admission compatibility and synchronous refusal", () => {
  const token = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const deliveryKey = "process-job:fictional";
  const liveBody = { id: "input", text: "Inspect child", receivedAt: "2026-08-14T10:00:03.000Z", deliveryKey, processJobWakeAttempt: token };
  const turnBody = { client: "web", conversationId: "web:fictional", text: "Inspect child", processJobWakeDeliveryKey: deliveryKey,
    processJobWakeAttempt: token, metadata: { web: { turnId: "fictional-turn" } } };

  it("passes parent-interruption steering keys through without invoking process-job admission", async () => {
    const claim = vi.fn(async () => false); const release = vi.fn(async () => false);
    const offer = vi.fn(() => ({ status: "accepted" as const, settled: Promise.resolve({ status: "applied" as const, runId: "parent-run" }) }));
    running = await startTuiAdapter({ port: 0, processJobWakeAdmission: { claim, release },
      responder: { respond: async () => ({ text: "ok" }), offerLiveInput: offer } });
    const response = await fetch(`${running.baseUrl}/v1/conversations/web%3Afictional/live-input`, { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ ...liveBody, processJobWakeAttempt: undefined,
        deliveryKey: "parent-interruption:fictional" }) });
    expect(await response.json()).toMatchObject({ status: "applied" }); expect(offer).toHaveBeenCalledOnce();
    expect(claim).not.toHaveBeenCalled(); expect(release).not.toHaveBeenCalled();
  });

  it("releases an exact token-less legacy safe refusal before accepting its live follow-up", async () => {
    const calls: string[] = []; const boundaries: string[] = [];
    const claim = vi.fn(async (_key: string, attempt: string, boundary: string) => { expect(attempt).toBe(""); boundaries.push(boundary); calls.push("claim"); return true; });
    const release = vi.fn(async (_key: string, attempt: string, boundary: string) => { expect(attempt).toBe(""); expect(boundary).toBe(boundaries[0]); calls.push("release"); return true; });
    const respond = vi.fn(async () => { calls.push("respond"); return { text: "ok" }; });
    running = await startTuiAdapter({ port: 0, processJobWakeAdmission: { claim, release }, responder: { respond,
      offerLiveInput: () => ({ status: "unavailable", reason: "inactive" }) } });
    const response = await fetch(`${running.baseUrl}/v1/conversations/web%3Afictional/live-input`, { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ ...liveBody, processJobWakeAttempt: undefined }) });
    expect(await response.json()).toMatchObject({ status: "unavailable" });
    await readFrames(await postTurn(running.baseUrl, { ...turnBody, processJobWakeAttempt: undefined }));
    expect(calls).toEqual(["claim", "release", "claim", "respond"]); expect(respond).toHaveBeenCalledOnce();
  });

  it("refuses an already-active target before marking a new wake boundary", async () => {
    let finish!: () => void; const pending = new Promise<void>((resolve) => { finish = resolve; });
    const claim = vi.fn(async () => true); const release = vi.fn(async () => true);
    const respond = vi.fn(async () => { await pending; return { text: "done" }; });
    running = await startTuiAdapter({ port: 0, processJobWakeAdmission: { claim, release },
      responder: { respond, liveInputOwnership: { version: 1 } } });
    const original = await postTurn(running.baseUrl, { ...turnBody, processJobWakeAttempt: undefined, processJobWakeDeliveryKey: undefined });
    try {
      const refused = await postTurn(running.baseUrl, turnBody); expect(refused.ok).toBe(false);
      expect(claim).not.toHaveBeenCalled(); expect(release).not.toHaveBeenCalled(); expect(respond).toHaveBeenCalledOnce();
    } finally { finish(); await readFrames(original); }
  });

  it.each(["turn", "steer"] as const)("releases its exact boundary if stopping begins while the %s claim persists", async (kind) => {
    let persisted!: () => void; const marking = new Promise<void>((resolve) => { persisted = resolve; });
    const claim = vi.fn(async (_key: string, _attempt: string, _boundary: string) => { await marking; return true; }); const release = vi.fn(async () => true);
    const respond = vi.fn(async () => ({ text: "ok" }));
    const offer = vi.fn(() => ({ status: "unavailable" as const, reason: "inactive" as const }));
    running = await startTuiAdapter({ port: 0, processJobWakeAdmission: { claim, release }, responder: { respond, offerLiveInput: offer } });
    const request = kind === "turn" ? postTurn(running.baseUrl, turnBody) : fetch(`${running.baseUrl}/v1/conversations/web%3Afictional/live-input`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(liveBody) });
    await vi.waitFor(() => expect(claim).toHaveBeenCalledOnce()); const stopping = running.stop(); persisted();
    expect((await request).ok).toBe(false); await stopping;
    expect(release).toHaveBeenCalledWith(...claim.mock.calls[0]!); expect(respond).not.toHaveBeenCalled(); expect(offer).not.toHaveBeenCalled();
  });
});

it("strictly separates streamed dispatches and preserves browser/entry guards without projecting the grant", async () => {
  const steps: string[] = [];
  const grant = "g".repeat(43);
  running = await startTuiAdapter({ host: "127.0.0.1", port: 0, browserIntent: {
    sourceId: "example", agentEntry: { version: 1 }, computerUse: { configured: true },
    run: async (_scope, _metadata, respond) => { steps.push("manual"); return respond(); },
    arm: async (_scope, _metadata, respond) => { steps.push("entry"); return respond(); },
    runUpload: async (scope, _metadata, respond) => { expect(scope.grant).toBe(grant); steps.push("transfer"); return respond(); },
  }, responder: scriptedResponder(async request => {
    steps.push("respond");
    expect(request.attachments).toBeUndefined();
    expect(JSON.stringify(request)).not.toContain(grant);
    return { text: "done" };
  }) });
  const { baseUrl } = running;
  const { capabilities } = await (await fetch(`${baseUrl}/v1/info`)).json() as { capabilities: { browserIntent: { instance: string } } };
  expect(capabilities).toMatchObject({ uploadStreams: { version: 1 } });
  const { instance } = capabilities.browserIntent;
  const web = { threadId: "thread", turnId: "turn", userMessageId: "message", ownerText: "" };
  const body = { conversationId: "web:thread", text: "", client: "web", uploadGrant: grant, metadata: { web } };
  const post = (raw: string, extra: Record<string, string> = {}) => fetch(`${baseUrl}/v1/upload-turns`, { method: "POST",
    headers: { "content-type": "application/json", "x-mono-upload-instance": instance, ...extra }, body: raw });
  expect((await postTurn(baseUrl, body)).status).toBe(400);
  for (const invalid of [{ attachments: [] }, { path: "/input" }, { conversationId: "web:other" }, { client: "tui" }]) {
    expect((await post(JSON.stringify({ ...body, ...invalid }))).status).toBe(400);
  }
  expect((await post(JSON.stringify(body), { "x-mono-upload-instance": "stale" })).status).toBe(400);
  expect((await post(JSON.stringify(body), { "content-encoding": "gzip" })).status).toBe(400);
  expect((await post(`{"uploadGrant":"bad",${JSON.stringify(body).slice(1)}`)).status).toBe(400);
  expect(steps).toEqual([]);
  const positive = { ...body, browserIntent: { version: 2, sourceId: "example", instance, dispatchId: "d".repeat(43), computer: true },
    agentEntry: { version: 1, sourceId: "example", instance, entryId: "e".repeat(43), browser: "isolated" },
    metadata: { web: { ...web, computerUse: { schema: 1 }, agentEntry: { schema: 1, browser: "isolated" } } } };
  expect((await post(JSON.stringify(positive))).status).toBe(400);
  const response = await post(JSON.stringify(positive), { "x-mono-browser-instance": instance });
  expect(await readFrames(response)).toMatchObject([{ kind: "finish", finalText: "done" }]);
  expect(steps).toEqual(["manual", "entry", "transfer", "respond"]);
});
