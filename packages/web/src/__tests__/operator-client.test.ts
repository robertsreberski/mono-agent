import { COMPACTION_PREVIEW_CHALLENGE_HEADER, COMPACTION_PREVIEW_RECEIPT_HEADER, compactionPreviewReceipt } from "@mono-agent/channel-operator/client";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";

import { describe, expect, it, vi } from "vitest";
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "undici";

import {
  AGENT_CONTEXT_IMPORT_MAX_TEXT_BYTES,
  MAX_INFO_PROVIDER_ID_BYTES,
  MAX_INFO_PROVIDER_ITEMS,
} from "@mono-agent/contracts";

import { OperatorClient } from "../operator-client.js";
import { fakeProcessJob } from "./helpers.js";

function turnInput() {
  return {
    conversationId: "c",
    text: "prompt",
    attachments: [],
    metadata: {},
    signal: new AbortController().signal,
    onFrame() {},
  } as const;
}

const cronSummary = (overrides: Record<string, unknown> = {}) => ({
  projection: "summary",
  runId: "cron:daily%3Abrief:2026-08-14T10:00:00.000Z",
  jobId: "daily:brief",
  scheduledAt: "2026-08-14T10:00:00.000Z",
  orderedAt: "2026-08-14T10:00:00.000Z",
  sequence: 1,
  trigger: "scheduled",
  status: "succeeded",
  eventCount: 1,
  ...overrides,
});

const replyPartOutcomes = [{
  partIndex: 0,
  partType: "attachment",
  status: "failed",
  code: "unsupported_destination",
  message: "Attachment reply parts are unsupported on this destination.",
}];

describe("OperatorClient", () => {
  it("never admits by headers or falls back from positive dispatch, and rejects echoed proofs", async () => {
    const baseUrl = "http://127.0.0.1:1234/gui";
    const intent = { version: 1, mode: "shared", instance: crypto.randomUUID(), sourceId: "agent-one", dispatchId: "D".repeat(43) } as const;
    for (const status of [200, 404]) {
      const onAdmitted = vi.fn();
      const onFrame = vi.fn();
      const fetchImpl = vi.fn(async (_url: string | Request | URL, _init?: RequestInit) => new Response(
        JSON.stringify({ kind: "append", delta: intent.dispatchId }) + "\n", { status,
          headers: { "content-type": status === 200 ? "application/x-ndjson" : "text/plain" } }));
      const client = new OperatorClient({ baseUrl, fetchImpl });
      await expect(client.turn({ ...turnInput(), browserIntent: intent, onAdmitted, onFrame }))
        .rejects.toMatchObject({ code: status === 200 ? "invalid_operator_frame" : "agent_http_error" });
      expect(fetchImpl).toHaveBeenCalledOnce();
      const [url, init] = fetchImpl.mock.calls[0]!;
      expect(url).toBe(`${baseUrl}/v1/browser/turns`);
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("X-Mono-Browser-Instance")).toBe(intent.instance);
      expect(JSON.parse(String(init?.body))).toMatchObject({ browserIntent: intent, metadata: {} });
      expect(onFrame).not.toHaveBeenCalled();
      expect(onAdmitted).not.toHaveBeenCalled();
    }
  });

  it("does not infer browser intent from older or malformed capabilities", async () => {
    const valid = { version: 1, instance: crypto.randomUUID(), sourceId: "agent-one" };
    for (const browserIntent of [undefined, null, {}, { ...valid, version: 2 }, { ...valid, instance: "old" },
      { ...valid, sourceId: "" }, { ...valid, extra: true }]) {
      const client = new OperatorClient({ baseUrl: "http://127.0.0.1:1234/gui",
        fetchImpl: async () => Response.json({ schema: 1, capabilities: { browserReadiness: valid, browserIntent } }) });
      expect(await client.info()).not.toHaveProperty("browserIntent");
    }
  });

  it("fails closed on missing/malformed restart capability and preserves verified keyless support", async () => {
    for (const capability of [undefined, null, {}, { supported: "true" }, { supported: true, reason: "unexpected" }, { supported: true, url: "http://elsewhere" }]) {
      const client = new OperatorClient({ baseUrl: "http://127.0.0.1:1234/gui",
        fetchImpl: async () => Response.json({ schema: 1, pid: 123, capabilities: { restart: capability } }) });
      expect((await client.info()).restart.supported).toBe(false);
    }
    const client = new OperatorClient({ baseUrl: "http://127.0.0.1:1234/gui",
      fetchImpl: async () => Response.json({ schema: 1, pid: 123, capabilities: { restart: { supported: true } } }) });
    expect((await client.info()).restart).toEqual({ supported: true });
  });

  it("bounds restart responses and treats unknown outcomes as ambiguous, not refused", async () => {
    const calls: string[] = [];
    let response = Response.json({ operation: { id: "op-1" }, process: { pid: 123, startedAt: "2026-09-23T10:00:00.000Z" } }, { status: 202 });
    const client = new OperatorClient({ baseUrl: "http://127.0.0.1:1234/gui",
      fetchImpl: (async (input, init) => { calls.push(String(input)); expect(init?.body).toBe("{}"); return response; }) as typeof fetch });
    await expect(client.restart()).resolves.toEqual({ kind: "accepted", operationId: "op-1", pid: 123 });
    response = Response.json({ operation: { id: "op-1" }, error: { code: "restart_in_progress" } }, { status: 409 });
    await expect(client.restart()).resolves.toEqual({ kind: "in_progress", operationId: "op-1" });
    response = Response.json({ error: { code: "restart_unsupported", message: "Restart=no" } }, { status: 409 });
    await expect(client.restart()).resolves.toEqual({ kind: "refused", reason: "Restart=no" });
    response = Response.json({ error: { code: "restart_in_progress" } }, { status: 409 });
    await expect(client.restart()).rejects.toMatchObject({ code: "restart_unconfirmed" });
    response = Response.json({ unexpected: true }, { status: 202 });
    await expect(client.restart()).rejects.toMatchObject({ code: "restart_unconfirmed" });
    expect(calls).toEqual(Array(5).fill("http://127.0.0.1:1234/gui/v1/restart"));
  });
  it("requires a fresh exact-instance response receipt on credential-discovered previews", async () => {
    const instance = "abcdef01-2345-4678-89ab-cdef01234567", operationId = "abcdef02-2345-4678-89ab-cdef01234567";
    const receiptKey = Buffer.alloc(32, 2).toString("base64url");
    const text = JSON.stringify({ text: "Synthetic retained checkpoint.", redacted: false });
    let mode = "valid", prior: string | undefined;
    const client = new OperatorClient({ baseUrl: "http://127.0.0.1:45678/gui", compactionPreviewBearer: "fixture-bearer",
      compactionPreviewProof: { instance, receiptKey }, fetchImpl: (async (_input, init) => {
        expect(init?.redirect).toBe("error");
        const challenge = new Headers(init?.headers).get(COMPACTION_PREVIEW_CHALLENGE_HEADER)!;
        let receipt = compactionPreviewReceipt(receiptKey, instance, challenge, mode === "other-owner" ? "web:other" : "web:fixture", operationId, text);
        if (mode === "replay") receipt = prior!;
        if (mode === "valid") prior = receipt;
        return new Response(mode === "changed" ? JSON.stringify({ text: "Replacement listener text", redacted: false }) : text,
          { headers: mode === "unsigned" ? {} : { [COMPACTION_PREVIEW_RECEIPT_HEADER]: receipt } });
      }) as typeof fetch });
    await expect(client.getCompactionPreview("web:fixture", operationId)).resolves.toEqual(JSON.parse(text));
    for (mode of ["replay", "unsigned", "other-owner", "changed"]) {
      await expect(client.getCompactionPreview("web:fixture", operationId)).resolves.toBeUndefined();
    }
  });

  it("carries bounded settled manual failure accounting and rejects prose fields", async () => {
    const accounting = { version: 2, usageIncluded: false, requests: [{ requestId: "fictional:1", model: "faux:summary", status: "rejected", providerInvoked: false, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 }] };
    let invalid = false;
    const client = new OperatorClient({ baseUrl: "http://127.0.0.1:1234", fetchImpl: async () => Response.json({ status: "failed", trigger: "manual", operationId: "fictional", accounting: invalid ? { ...accounting, summary: "Do not expose prose" } : accounting }) });
    await expect(client.compactConversation("fictional")).resolves.toMatchObject({ status: "failed", accounting });
    invalid = true;
    await expect(client.compactConversation("fictional")).rejects.toMatchObject({ code: "invalid_compaction_response" });
  });

  it("keeps a future manual compaction reason neutral without leaking provider text", async () => {
    const client = new OperatorClient({ baseUrl: "http://127.0.0.1:1234", fetchImpl: async () => Response.json({
      status: "failed", trigger: "manual", operationId: "fictional", reason: "unknown_future_code",
      httpStatus: 502, message: "Fictional unsafe provider text",
    }) });
    await expect(client.compactConversation("fictional")).resolves.toEqual({
      status: "failed", trigger: "manual", operationId: "fictional", tokenCountsExact: false,
    });
  });

  it("does not replay a streamed compaction when its terminal outcome is lost", async () => {
    const operationId = "abcdef01-2345-4678-89ab-cdef01234567";
    const first = { operationId, sequence: 3, stage: "summarize", part: "prefix", attempt: 1 };
    const fetchImpl = vi.fn(async () => new Response([
      { kind: "progress", progress: { ...first, summary: "Fictional private summary" } },
      { kind: "progress", progress: { ...first, sequence: 2 } },
      { kind: "progress", progress: { ...first, operationId: "abcdef02-2345-4678-89ab-cdef01234567", sequence: 4 } },
      { kind: "progress", progress: { ...first, stage: "invented", sequence: 4 } },
    ].map(row => JSON.stringify(row)).join("\n"), { headers: { "content-type": "application/x-ndjson" } }));
    const observer = vi.fn(async () => { throw new Error("Observer failure"); });
    const client = new OperatorClient({ baseUrl: "http://127.0.0.1:1234", fetchImpl });
    await expect(client.compactConversation("web:example", {}, observer)).rejects.toMatchObject({ code: "compaction_outcome_unknown" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(observer.mock.calls).toEqual([[first]]);
  });

  it("feature-detects v1 manual compaction and posts only the exact conversation", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const client = new OperatorClient({ baseUrl: "http://127.0.0.1:1234/gui", apiKey: "fixture", fetchImpl: (async (input, init) => {
      const url = String(input);
      if (url.endsWith("/v1/info")) return Response.json({ schema: 1, capabilities: { manualCompaction: { version: 1 } } });
      calls.push({ url, body: init?.body });
      expect((init?.headers as Record<string, string>).authorization).toBe("Bearer fixture");
      return Response.json({ status: "succeeded", trigger: "manual", operationId: "one", tokensBefore: 1000, tokensAfter: 200 });
    }) as typeof fetch });
    await expect(client.info()).resolves.toMatchObject({ supportsManualCompaction: true });
    await expect(client.compactConversation("web:a/b")).resolves.toMatchObject({ status: "succeeded", tokensAfter: 200 });
    await client.compactConversation("web:a", { model: "anthropic:claude-opus-4-8" });
    expect(calls).toEqual([
      { url: "http://127.0.0.1:1234/gui/v1/conversations/web%3Aa%2Fb/compact", body: "{}" },
      { url: "http://127.0.0.1:1234/gui/v1/conversations/web%3Aa/compact", body: '{"model":"anthropic:claude-opus-4-8"}' },
    ]);
  });
  it("allows a 15-minute manual compaction budget and preserves lost-response classification", async () => {
    const { MANUAL_COMPACTION_TIMEOUT_MS } = await import("../operator-client.js");
    expect(MANUAL_COMPACTION_TIMEOUT_MS).toBe(15 * 60_000);
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const client = new OperatorClient({ baseUrl: "http://127.0.0.1:1234/gui", fetchImpl: (async (_url, init) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      expect(init?.signal?.aborted).toBe(false);
      throw new DOMException("timed out", "TimeoutError");
    }) as typeof fetch });
    try {
      await expect(client.compactConversation("web:fictional")).rejects.toMatchObject({ code: "compaction_outcome_unknown" });
      expect(timeout).toHaveBeenCalledWith(MANUAL_COMPACTION_TIMEOUT_MS);
    } finally { timeout.mockRestore(); }
  });

  it("parses account verification and a model-less credential rejection through the shared contract", async () => {
    const snapshot = {
      schema: "mono-agent.provider-auth.v1", generatedAt: "2026-09-14T12:00:00.000Z",
      providers: [{ providerId: "anthropic", label: "Anthropic", usages: [], state: "present", methods: [],
        verification: "verified_by_account_request", verifiedAt: "2026-09-14T12:00:00.000Z" }],
    };
    const client = new OperatorClient({ baseUrl: "http://127.0.0.1:1234", fetchImpl: async () => Response.json(snapshot) });
    expect(await client.providerAuthStatus()).toEqual(snapshot);
    const rejected = { ...snapshot, providers: [{ ...snapshot.providers[0], verification: "not_verified", lastFailure: {
      kind: "provider_auth", message: "Provider rejected the configured credential.", observedAt: snapshot.generatedAt,
    } }] };
    const rejectedClient = new OperatorClient({ baseUrl: "http://127.0.0.1:1234", fetchImpl: async () => Response.json(rejected) });
    expect(await rejectedClient.providerAuthStatus()).toEqual(rejected);
  });

  it("accepts only a sufficient v1 context-import capability", async () => {
    const info = async (contextImport: unknown) => await new OperatorClient({
      baseUrl: "http://127.0.0.1:1234/gui",
      fetchImpl: (async () => Response.json({
        schema: 1,
        capabilities: { contextImport },
      })) as typeof fetch,
    }).info();

    await expect(info({ version: 1, maxTextBytes: AGENT_CONTEXT_IMPORT_MAX_TEXT_BYTES }))
      .resolves.toMatchObject({ contextImport: { version: 1, maxTextBytes: AGENT_CONTEXT_IMPORT_MAX_TEXT_BYTES } });
    await expect(info({ version: 2, maxTextBytes: AGENT_CONTEXT_IMPORT_MAX_TEXT_BYTES }))
      .resolves.not.toHaveProperty("contextImport");
    await expect(info({ version: 1, maxTextBytes: AGENT_CONTEXT_IMPORT_MAX_TEXT_BYTES - 1 }))
      .resolves.not.toHaveProperty("contextImport");
  });

  it("distinguishes definitive fork rejections from missing receipts and preserves typed failures", async () => {
    const request = { childConversationId: "web:child", idempotencyKey: "one", boundary: { kind: "all" } } as const;
    const fork = (response?: Response) => new OperatorClient({ baseUrl: "http://127.0.0.1:1234", fetchImpl: async () => {
      if (!response) throw new TypeError("network failure");
      return response;
    } }).forkContext("web:parent", request);
    for (const status of [400, 401, 413]) {
      const response = status === 400 ? Response.json({ error: "invalid JSON" }, { status }) : new Response("Rejected", { status });
      await expect(fork(response)).rejects.toMatchObject({ code: "context_fork_rejected", status });
    }
    for (const response of [undefined, new Response("bad gateway", { status: 502 }), Response.json({})]) {
      await expect(fork(response)).rejects.toMatchObject({ code: "context_fork_outcome_unknown" });
    }
    for (const [status, reason] of [[422, "cancelled"], [500, "summary_failed"]] as const) {
      const receipt = { status: "failed", reason };
      await expect(fork(Response.json(receipt, { status }))).resolves.toEqual(receipt);
    }
  });

  it.each(["committed", "duplicate"])("keeps a valid %s receipt without trusting missing or invalid summary signatures", async status => {
    const text = "Fictional checkpoint";
    const accounting = status === "duplicate" ? null : { input: 12, output: 4, cacheRead: 0, cacheWrite: 0, costUsd: null };
    const receipt = { status, bytes: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex"), accounting };
    const request = { childConversationId: "web:child", idempotencyKey: "one", boundary: { kind: "all" } } as const;
    let response = Response.json(receipt);
    const client = new OperatorClient({ baseUrl: "http://127.0.0.1:1234", compactionPreviewBearer: "fixture-owner",
      compactionPreviewProof: { instance: randomUUID(), receiptKey: Buffer.alloc(32, 1).toString("base64url") },
      fetchImpl: async () => response });
    await expect(client.forkContext("web:parent", request)).resolves.toEqual(receipt);
    response = Response.json({ ...receipt, text });
    await expect(client.forkContext("web:parent", request)).resolves.toEqual(receipt);
    response = Response.json({ ...receipt, text }, { headers: { [COMPACTION_PREVIEW_RECEIPT_HEADER]: "x".repeat(43) } });
    await expect(client.forkContext("web:parent", request)).resolves.toEqual(receipt);
    response = Response.json({ ...receipt, text, bytes: -1 });
    await expect(client.forkContext("web:parent", request)).rejects.toMatchObject({ code: "context_fork_outcome_unknown" });
  });

  it("reports an unknown outcome on a fork timeout without retrying", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(AbortSignal.abort());
    const fetchImpl = vi.fn(async () => { throw new DOMException("timed out", "TimeoutError"); });
    const client = new OperatorClient({ baseUrl: "http://127.0.0.1:1234", fetchImpl });
    try {
      await expect(client.forkContext("web:parent", { childConversationId: "web:child", idempotencyKey: "one", boundary: { kind: "all" } }))
        .rejects.toMatchObject({ code: "context_fork_outcome_unknown", status: 504 });
      expect(fetchImpl).toHaveBeenCalledOnce();
    } finally { timeout.mockRestore(); }
  });

  it("posts canonical context import and preserves bounded conflict reasons", async () => {
    const requests: Array<{ url: string; body: string }> = [];
    const client = new OperatorClient({
      baseUrl: "http://127.0.0.1:1234/gui",
      fetchImpl: (async (input, init) => {
        const url = String(input);
        requests.push({ url, body: String(init?.body) });
        if (url.includes("conflict")) {
          return Response.json({
            error: { code: "context_import_conflict", message: "Import conflicts.", reason: "conversation_not_empty" },
          }, { status: 409 });
        }
        return Response.json({ imported: true, status: "appended", conversationId: "web:one" });
      }) as typeof fetch,
    });

    await expect(client.recordContextImport("web:one", "snapshot", "operation:one"))
      .resolves.toBe("appended");
    expect(requests[0]).toEqual({
      url: "http://127.0.0.1:1234/gui/v1/conversations/web%3Aone/context-imports",
      body: JSON.stringify({ text: "snapshot", idempotencyKey: "operation:one" }),
    });
    await expect(client.recordContextImport("conflict", "snapshot", "operation:two"))
      .rejects.toMatchObject({
        code: "context_import_conflict",
        status: 409,
        details: { reason: "conversation_not_empty" },
      });
  });

  it("keeps status, login, and check routes keyless without an agent key and sends the bearer when configured", async () => {
    const requests: { url: string; authorization: string | null; body?: string }[] = [];
    const baseStatus = {
      schema: "mono-agent.provider-auth.v1",
      generatedAt: "2026-09-06T12:00:00.000Z",
      providers: [],
    };
    const baseSession = {
      schema: "mono-agent.provider-auth-session.v1",
      id: "session-1", providerId: "opencode-go", authType: "api_key", strategy: "api_key_prompt",
      state: "succeeded", createdAt: "2026-09-06T12:00:00.000Z", updatedAt: "2026-09-06T12:00:01.000Z", expiresAt: "2026-09-06T12:20:00.000Z",
    };
    const checkSession = {
      schema: "mono-agent.provider-auth-check.v1",
      id: "check-1", state: "completed",
      createdAt: "2026-09-06T12:00:00.000Z", updatedAt: "2026-09-06T12:00:01.000Z", expiresAt: "2026-09-06T12:10:01.000Z",
      results: [{ providerId: "opencode-go", label: "OpenCode Go", state: "passed", model: "opencode-go:kimi-k2.6", selectionBasis: "catalog_pricing", checkedAt: "2026-09-06T12:00:01.000Z", code: "passed", message: "Provider request succeeded." }],
    };
    const fetchImpl = (async (input, init) => {
      const url = String(input);
      requests.push({
        url,
        authorization: new Headers(init?.headers).get("authorization"),
        ...(typeof init?.body === "string" ? { body: init.body } : {}),
      });
      if (url.endsWith("/v1/info")) {
        return Response.json({ schema: 1, capabilities: { providerAuth: { version: 1, checks: { version: 1 } } } });
      }
      if (url.endsWith("/v1/provider-auth")) return Response.json(baseStatus);
      if (url.includes("/provider-auth/checks")) return Response.json(checkSession);
      return Response.json(baseSession);
    }) as typeof fetch;
    const keyless = new OperatorClient({
      baseUrl: "http://127.0.0.1:1234/gui",
      fetchImpl,
    });
    const protectedClient = new OperatorClient({
      baseUrl: "http://127.0.0.1:1234/gui",
      apiKey: "owner-key",
      fetchImpl,
    });

    expect(await keyless.info()).toMatchObject({ supportsProviderAuth: true, supportsProviderAuthChecks: true });
    await keyless.providerAuthStatus();
    await keyless.startProviderAuth({
      providerId: "opencode-go",
      authType: "api_key",
      strategy: "api_key_prompt",
    });
    expect(await keyless.startProviderAuthCheck({ idempotencyKey: "keyless-click" })).toEqual(checkSession);
    expect(requests.filter(({ url }) => url.includes("/v1/provider-auth")))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ authorization: null }),
      ]));
    expect(requests.filter(({ url }) => url.includes("/v1/provider-auth")))
      .toEqual(expect.not.arrayContaining([
        expect.objectContaining({ authorization: expect.any(String) }),
      ]));
    const secret = "PROVIDER_AUTH_SECRET_SENTINEL";
    const result = await protectedClient.submitProviderAuth("session-1", { promptId: "prompt-1", value: secret });
    expect(result.state).toBe("succeeded");
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(requests.at(-1)).toMatchObject({ authorization: "Bearer owner-key" });
    expect(requests.at(-1)?.body).toContain(secret);
    expect(await protectedClient.startProviderAuthCheck({ idempotencyKey: "click-one" })).toEqual(checkSession);
    expect(requests.at(-1)).toMatchObject({ authorization: "Bearer owner-key" });
    expect(requests.at(-1)?.body).toBe(JSON.stringify({ idempotencyKey: "click-one" }));
  });

  it("preserves provider-check cooldown status and Retry-After metadata", async () => {
    const client = new OperatorClient({
      baseUrl: "http://127.0.0.1:1234/gui",
      fetchImpl: (async () => Response.json({
        error: { code: "provider_auth_rate_limited", message: "Wait before running provider checks again." },
      }, { status: 429, headers: { "Retry-After": "23" } })) as typeof fetch,
    });
    await expect(client.startProviderAuthCheck({ idempotencyKey: "click" })).rejects.toMatchObject({
      code: "provider_auth_rate_limited",
      status: 429,
      details: { retryAfterSeconds: 23 },
    });
  });

  it("preserves terminal provider-auth absence for polling clients", async () => {
    const client = new OperatorClient({
      baseUrl: "http://127.0.0.1:1234/gui",
      fetchImpl: (async () => Response.json({
        error: { code: "provider_auth_not_found", message: "Provider auth check was not found." },
      }, { status: 404 })) as typeof fetch,
    });

    await expect(client.providerAuthCheck("expired-check")).rejects.toMatchObject({
      code: "provider_auth_not_found",
      status: 404,
    });
  });

  it("parses the provider summary on the bounds the producer publishes against", async () => {
    // These bounds are one contract, not two guesses. Chosen locally they
    // drifted: a 256-byte provider id the catalog publishes was dropped here at
    // 128, and the route provider the producer deliberately admitted first was
    // cut here at entry 65 of 71. Read the shared numbers, and read the window
    // as the PREFIX the producer orders its route providers into.
    const atBound = `p${"i".repeat(MAX_INFO_PROVIDER_ID_BYTES - 1)}`;
    const overBound = `${atBound}x`;
    const client = new OperatorClient({
      baseUrl: "http://127.0.0.1:1234/gui",
      fetchImpl: (async () => Response.json({
        schema: 1,
        capabilities: { attachments: true },
        providers: [
          { id: "anthropic", label: "Anthropic" },
          { id: atBound },
          { id: overBound },
          ...Array.from({ length: MAX_INFO_PROVIDER_ITEMS }, (_unused, index) => ({
            id: `vendor-${String(index).padStart(5, "0")}`,
          })),
        ],
      })) as typeof fetch,
    });

    const ids = (await client.info()).providers?.map((provider) => provider.id) ?? [];
    // The window is a prefix cut, so the head of the wire order survives whole.
    expect(ids).toHaveLength(MAX_INFO_PROVIDER_ITEMS);
    expect(ids[0]).toBe("anthropic");
    expect(ids).toContain(atBound);
    // One byte over is still refused -- the bound is shared, not absent.
    expect(ids).not.toContain(overBound);
    expect(ids.at(-1)).toBe(`vendor-${String(MAX_INFO_PROVIDER_ITEMS - 3).padStart(5, "0")}`);
  });

  it("parses compact cron pages and bounded detail through distinct encoded routes", async () => {
    const requests: string[] = [];
    const client = new OperatorClient({
      baseUrl: "http://127.0.0.1:1234/gui",
      fetchImpl: (async (input) => {
        const url = String(input);
        requests.push(url);
        return url.includes("/runs?")
          ? Response.json({ runs: [cronSummary({ replyPartOutcomes })], nextCursor: "older" })
          : Response.json({
              run: cronSummary({
                projection: "detail",
                replyPartOutcomes,
                events: [{ type: "runtime_warning", message: "bounded" }],
                eventsIncluded: 1,
              }),
            });
      }) as typeof fetch,
    });

    await expect(client.cronRuns("daily:brief", { limit: 100 })).resolves.toMatchObject({
      runs: [{ projection: "summary", eventCount: 1, replyPartOutcomes }],
      nextCursor: "older",
    });
    await expect(client.cronRun("daily:brief", cronSummary().runId)).resolves.toMatchObject({
      projection: "detail",
      eventsIncluded: 1,
      replyPartOutcomes,
    });
    expect(requests).toEqual([
      "http://127.0.0.1:1234/gui/v1/cron/jobs/daily%3Abrief/runs?limit=100",
      `http://127.0.0.1:1234/gui/v1/cron/jobs/daily%3Abrief/runs/${encodeURIComponent(cronSummary().runId)}`,
    ]);
  });

  it.each([
    ["summary events", { runs: [{ ...cronSummary(), events: [] }] }],
    ["unknown summary field", { runs: [{ ...cronSummary(), future: true }] }],
    ["wrong projection", { runs: [cronSummary({ projection: "detail", events: [], eventsIncluded: 0 })] }],
  ])("fails closed on cron pages with %s", async (_label, page) => {
    const client = new OperatorClient({
      baseUrl: "http://127.0.0.1:1234/gui",
      fetchImpl: (async () => Response.json(page)) as typeof fetch,
    });
    await expect(client.cronRuns("daily:brief", { limit: 100 }))
      .rejects.toMatchObject({ code: "invalid_operator_cron" });
  });

  it("fails closed on malformed detail events and detail envelopes", async () => {
    const responses = [
      { run: cronSummary({ projection: "detail", events: [{ type: "runtime_warning" }], eventsIncluded: 1 }) },
      { run: cronSummary({ projection: "detail", events: [], eventsIncluded: 0 }), future: true },
    ];
    const client = new OperatorClient({
      baseUrl: "http://127.0.0.1:1234/gui",
      fetchImpl: (async () => Response.json(responses.shift())) as typeof fetch,
    });
    await expect(client.cronRun("daily:brief", "run-one"))
      .rejects.toMatchObject({ code: "invalid_operator_cron" });
    await expect(client.cronRun("daily:brief", "run-two"))
      .rejects.toMatchObject({ code: "invalid_operator_cron" });
  });

  it("uses only the independent owner bearer for strict process-job projections", async () => {
    const requests: Array<{ url: string; authorization: string | null; method: string }> = [];
    const projection = fakeProcessJob();
    const client = new OperatorClient({
      baseUrl: "http://127.0.0.1:1234/gui",
      apiKey: "ordinary-tui-key",
      processJobsBearer: "owner-job-key",
      fetchImpl: (async (input, init) => {
        const url = String(input);
        requests.push({
          url,
          authorization: new Headers(init?.headers).get("authorization"),
          method: init?.method ?? "GET",
        });
        return Response.json(projection);
      }) as typeof fetch,
    });

    await expect(client.getJob(projection.jobId)).resolves.toEqual(projection);
    await expect(client.cancelJob(projection.jobId)).resolves.toEqual(projection);
    expect(requests).toEqual([
      expect.objectContaining({ authorization: "Bearer owner-job-key", method: "GET" }),
      expect.objectContaining({ authorization: "Bearer owner-job-key", method: "POST" }),
    ]);
    await expect(new OperatorClient({ baseUrl: "http://127.0.0.1:1234/gui" }).getJob(projection.jobId))
      .rejects.toMatchObject({ code: "process_jobs_unavailable" });
  });

  it("parses capabilities/model metadata and rejects untrusted endpoints", async () => {
    expect(() => new OperatorClient({ baseUrl: "http://192.168.1.5:1234/gui" })).toThrowError(/non-loopback/u);
    const client = new OperatorClient({
      baseUrl: "http://127.0.0.1:1234/gui",
      fetchImpl: (async () => Response.json({
        schema: 1,
        label: "Agent",
        model: "p/m",
        effort: "high",
        models: ["p/m"],
        modelOptions: {
          "p/m": {
            effortLevels: ["low", "high"],
            effort: null,
            reasoning: true,
            contextWindow: 128_000,
          },
        },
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
        capabilities: { attachments: true, askUser: true },
      })) as typeof fetch,
    });
    await expect(client.info()).resolves.toEqual({
      schema: 1,
      restart: { supported: false, reason: "Agent restart needs a verified process identity." },
      label: "Agent",
      model: "p/m",
      effort: "high",
      models: ["p/m"],
      modelOptions: {
        "p/m": {
          effortLevels: ["low", "high"],
          effort: null,
          reasoning: true,
          contextWindow: 128_000,
        },
      },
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
      supportsAttachments: true,
      supportsHistoryAppend: false,
      supportsAskUser: true,
      supportsLiveInput: false,
    });
  });

  it("intersects additive targeting, reply attachment, and MCP Apps capabilities", async () => {
    const client = new OperatorClient({
      baseUrl: "http://127.0.0.1:1234/gui",
      fetchImpl: (async () => Response.json({
        schema: 1,
        capabilities: {
          liveInputTargeting: { version: 1 },
          replyAttachments: { version: 1, maxBytes: 20 * 1024 * 1024 },
          mcpApps: {
            bridgeVersion: 1,
            versions: ["future", "2025-11-21", "2026-01-26"],
            mimeTypes: ["text/html;profile=mcp-app"],
          },
        },
      })) as typeof fetch,
    });

    await expect(client.info()).resolves.toMatchObject({
      supportsLiveInputTargeting: true,
      replyAttachments: { version: 1, maxBytes: 20 * 1024 * 1024 },
      mcpApps: {
        bridgeVersion: 1,
        versions: ["2026-01-26", "2025-11-21"],
        mimeTypes: ["text/html;profile=mcp-app"],
      },
    });
  });

  it("drops malformed optional skill metadata without taking the agent offline", async () => {
    const client = new OperatorClient({
      baseUrl: "http://127.0.0.1:1234/gui",
      fetchImpl: (async () => Response.json({
        schema: 1,
        skills: {
          status: "ready",
          items: [{
            name: "research",
            description: "Find sources.",
            availability: "on-demand",
            reference: "/wrong",
          }],
          total: 1,
        },
        capabilities: {},
      })) as typeof fetch,
    });

    await expect(client.info()).resolves.toMatchObject({
      skills: { status: "ready", items: [], total: 1, truncated: true },
      supportsAttachments: false,
    });
  });

  it.each([
    {
      label: "an oversized description",
      item: {
        name: "research",
        description: "x".repeat(257),
        availability: "on-demand",
        reference: "$research",
      },
    },
    {
      label: "a non-canonical available name",
      item: {
        name: "plugin:research",
        description: "Find sources.",
        availability: "on-demand",
        reference: "$plugin:research",
      },
    },
  ])("drops $label while preserving a usable registry", async ({ item }) => {
    const client = new OperatorClient({
      baseUrl: "http://127.0.0.1:1234/gui",
      fetchImpl: (async () => Response.json({
        schema: 1,
        skills: { status: "ready", items: [item], total: 1 },
        capabilities: {},
      })) as typeof fetch,
    });

    await expect(client.info()).resolves.toMatchObject({
      skills: { status: "ready", items: [], total: 1, truncated: true },
    });
  });

  it("drops an individually malformed skill while preserving valid registry entries", async () => {
    const client = new OperatorClient({
      baseUrl: "http://127.0.0.1:1234/gui",
      fetchImpl: (async () => Response.json({
        schema: 1,
        skills: {
          status: "ready",
          items: [
            {
              name: "research",
              description: "Find sources.",
              availability: "on-demand",
              reference: "$research",
            },
            {
              name: "future-skill",
              description: "Uses a future wire status.",
              availability: "future",
            },
          ],
          total: 2,
        },
        capabilities: {},
      })) as typeof fetch,
    });

    await expect(client.info()).resolves.toMatchObject({
      skills: {
        status: "ready",
        items: [expect.objectContaining({ name: "research" })],
        total: 2,
        truncated: true,
      },
    });
  });

  it.each([
    {
      label: "duplicate names",
      registry: {
        status: "ready",
        items: [
          {
            name: "research",
            description: "Find sources.",
            availability: "on-demand",
            reference: "$research",
          },
          {
            name: "Research",
            description: "Find other sources.",
            availability: "inlined",
            reference: "$Research",
          },
        ],
        total: 2,
      },
    },
    {
      label: "inconsistent truncation",
      registry: {
        status: "ready",
        items: [],
        total: 1,
      },
    },
  ])("contains $label in optional skill metadata", async ({ registry }) => {
    const client = new OperatorClient({
      baseUrl: "http://127.0.0.1:1234/gui",
      fetchImpl: (async () => Response.json({
        schema: 1,
        skills: registry,
        capabilities: {},
      })) as typeof fetch,
    });

    await expect(client.info()).resolves.toMatchObject({
      skills: { status: "error", items: [] },
    });
  });

  it("posts live input to the encoded conversation and validates its settlement", async () => {
    let request: { url: string; body: unknown } | undefined;
    const client = new OperatorClient({
      baseUrl: "http://127.0.0.1:1234/gui",
      fetchImpl: (async (input, init) => {
        request = { url: String(input), body: JSON.parse(String(init?.body)) };
        return Response.json({ status: "applied", runId: "run-7" });
      }) as typeof fetch,
    });

    await expect(client.liveInput({
      conversationId: "web:thread/one",
      id: "input-1",
      text: "Use the new constraint",
      receivedAt: "2026-07-21T09:00:00.000Z",
      deliveryKey: "process-job:job-7",
      targetTurnId: "web-turn-7",
      targetRunId: "run-7",
    })).resolves.toEqual({ status: "applied", runId: "run-7" });
    expect(request).toEqual({
      url: "http://127.0.0.1:1234/gui/v1/conversations/web%3Athread%2Fone/live-input",
      body: {
        id: "input-1",
        text: "Use the new constraint",
        receivedAt: "2026-07-21T09:00:00.000Z",
        deliveryKey: "process-job:job-7",
        targetTurnId: "web-turn-7",
        targetRunId: "run-7",
      },
    });
  });

  it("parses explicit uncertain live-input settlement and rejects unknown statuses", async () => {
    const responses = [
      { status: "uncertain", reason: "delivery_uncertain" },
      { status: "future_result", reason: "retry_me" },
    ];
    const client = new OperatorClient({
      baseUrl: "http://127.0.0.1:1234/gui",
      fetchImpl: (async () => Response.json(responses.shift())) as typeof fetch,
    });
    const input = {
      conversationId: "web:thread",
      id: "input",
      text: "Guide",
      receivedAt: "2026-07-21T09:00:00.000Z",
    };
    await expect(client.liveInput(input)).resolves.toEqual({
      status: "uncertain",
      reason: "delivery_uncertain",
    });
    await expect(client.liveInput(input)).rejects.toMatchObject({ code: "invalid_operator_live_input" });
  });

  it("reads and submits structured AskUser state on the encoded conversation route", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const snapshot = {
      interactionId: "ask-test",
      questions: [],
      answers: [],
      activeQuestionIndex: 0,
      status: "pending",
      createdAt: "2026-07-21T09:00:00.000Z",
      expiresAt: "2026-07-21T09:10:00.000Z",
    } as const;
    const client = new OperatorClient({
      baseUrl: "http://127.0.0.1:1234/gui",
      fetchImpl: (async (input, init) => {
        requests.push({ url: String(input), ...(init === undefined ? {} : { init }) });
        return init?.method === "POST"
          ? Response.json({ accepted: true, snapshot: { ...snapshot, status: "answered" } })
          : Response.json({ ask: snapshot });
      }) as typeof fetch,
    });

    await expect(client.pendingAsk("web:thread/one")).resolves.toEqual(snapshot);
    await expect(client.submitAsk("web:thread/one", "ask-test", [{
      questionId: "q0",
      selectedOptionIds: ["q0o0"],
    }])).resolves.toMatchObject({ accepted: true, snapshot: { status: "answered" } });

    expect(requests.map((request) => request.url)).toEqual([
      "http://127.0.0.1:1234/gui/v1/conversations/web%3Athread%2Fone/ask",
      "http://127.0.0.1:1234/gui/v1/conversations/web%3Athread%2Fone/ask",
    ]);
    expect(JSON.parse(String(requests[1]?.init?.body))).toEqual({
      interactionId: "ask-test",
      answers: [{ questionId: "q0", selectedOptionIds: ["q0o0"] }],
    });
  });

  it("drops non-positive and non-integral context-window metadata", async () => {
    const client = new OperatorClient({
      baseUrl: "http://127.0.0.1:1234/gui",
      fetchImpl: (async () => Response.json({
        schema: 1,
        modelOptions: {
          zero: { contextWindow: 0 },
          negative: { contextWindow: -1 },
          fractional: { contextWindow: 4_096.5 },
          text: { contextWindow: "8192" },
          valid: { contextWindow: 8_192 },
        },
      })) as typeof fetch,
    });

    await expect(client.info()).resolves.toMatchObject({
      modelOptions: {
        zero: {},
        negative: {},
        fractional: {},
        text: {},
        valid: { contextWindow: 8_192 },
      },
    });
  });

  it("sends the web client marker/attachments and replays every NDJSON frame", async () => {
    let requestBody: Record<string, unknown> | undefined;
    const client = new OperatorClient({
      baseUrl: "http://127.0.0.1:1234/gui",
      apiKey: "key",
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response([
          JSON.stringify({ kind: "status", text: "thinking" }),
          JSON.stringify({ kind: "append", delta: "hello" }),
          JSON.stringify({
            kind: "finish",
            finalText: "hello",
            metadata: { runtime: { model: "actual" } },
            parts: [{
              type: "attachment",
              id: "part-1",
              reference: { scheme: "mono-agent-artifact", id: "artifact-1" },
              name: "report.txt",
              mediaType: "text/plain",
              sizeBytes: 2,
              integrityId: `sha256:${"a".repeat(64)}`,
            }],
          }),
          "",
        ].join("\n"), { headers: { "content-type": "application/x-ndjson" } });
      }) as typeof fetch,
    });
    const frames: unknown[] = [];
    let admitted = false;
    const result = await client.turn({
      conversationId: "web:thread",
      text: "prompt",
      attachments: [{ kind: "document", mimeType: "text/plain", data: "aGk=", name: "a.txt", sizeBytes: 2 }],
      metadata: { web: { model: "p/m" }, tui: { model: "p/m" } },
      signal: new AbortController().signal,
      onAdmitted() { admitted = true; },
      onFrame(frame) {
        expect(admitted).toBe(true);
        frames.push(frame);
      },
    });

    expect(requestBody).toMatchObject({ client: "web", conversationId: "web:thread", text: "prompt" });
    expect(requestBody?.attachments).toEqual([{ kind: "document", mimeType: "text/plain", data: "aGk=", name: "a.txt", sizeBytes: 2 }]);
    expect(frames).toEqual([{ kind: "status", text: "thinking" }, { kind: "append", delta: "hello" }]);
    expect(result).toMatchObject({
      finalText: "hello",
      metadata: { runtime: { model: "actual" } },
      parts: [{ type: "attachment", reference: { id: "artifact-1" } }],
    });
  });

  it.each(["live-input", "compaction"])("waits for %s beyond the parser headers timeout", async (operation) => {
    const server = createServer((request, response) => {
      request.resume();
      const settle = setTimeout(() => response.end(JSON.stringify(operation === "compaction" ? { status: "succeeded", trigger: "manual", operationId: "long-compaction" } : { status: "applied", runId: "run-1" })), 1_500);
      response.once("close", () => clearTimeout(settle));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const previousDispatcher = getGlobalDispatcher();
    const testAgent = new Agent();
    setGlobalDispatcher(testAgent.compose(
      (dispatch) => (options, handler) => dispatch({
        ...options,
        // Fast parser timer: if liveInput uses ordinary fetch this fails before settlement.
        headersTimeout: options.headersTimeout === 0 ? 0 : 100,
      }, handler),
    ));
    try {
      const client = new OperatorClient({ baseUrl: `http://127.0.0.1:${String(port)}` });
      if (operation === "compaction") {
        await expect(client.compactConversation("web:thread")).resolves.toMatchObject({ status: "succeeded", operationId: "long-compaction" });
      } else await expect(client.liveInput({
        conversationId: "web:thread",
        id: "input-1",
        text: "Guide",
        receivedAt: "2026-09-01T10:00:00.000Z",
        signal: AbortSignal.timeout(4_000),
      })).resolves.toEqual({ status: "applied", runId: "run-1" });
    } finally {
      setGlobalDispatcher(previousDispatcher);
      await testAgent.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error === undefined ? resolve() : reject(error)));
    }
  });

  it("keeps a silent turn stream alive beyond the transport body timeout", async () => {
    const server = createServer((request, response) => {
      request.resume();
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      response.write(`${JSON.stringify({ kind: "status", text: "waiting" })}\n`);
      const finish = setTimeout(() => {
        response.end(`${JSON.stringify({ kind: "finish", finalText: "answered" })}\n`);
      }, 1_500);
      response.once("close", () => clearTimeout(finish));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const previousDispatcher = getGlobalDispatcher();
    const testAgent = new Agent();
    setGlobalDispatcher(testAgent.compose(
      (dispatch) => (options, handler) => dispatch({
        ...options,
        // Undici's fast parser timer is intentionally coarse; 100ms reliably
        // fires at about one second while keeping this regression quick.
        bodyTimeout: options.bodyTimeout === 0 ? 0 : 100,
      }, handler),
    ));
    try {
      const client = new OperatorClient({ baseUrl: `http://127.0.0.1:${String(port)}` });
      await expect(client.turn({
        ...turnInput(),
        signal: AbortSignal.timeout(4_000),
      })).resolves.toEqual({ finalText: "answered" });
    } finally {
      setGlobalDispatcher(previousDispatcher);
      await testAgent.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error === undefined ? resolve() : reject(error)));
    }
  });

  it("still tears down a long-lived turn when its caller aborts", async () => {
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let markClosed: (() => void) | undefined;
    const closed = new Promise<void>((resolve) => {
      markClosed = resolve;
    });
    const server = createServer((request, response) => {
      request.resume();
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      response.write(`${JSON.stringify({ kind: "status", text: "waiting" })}\n`);
      response.once("close", () => markClosed?.());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    try {
      const controller = new AbortController();
      const client = new OperatorClient({ baseUrl: `http://127.0.0.1:${String(port)}` });
      const turn = client.turn({
        ...turnInput(),
        signal: controller.signal,
        onFrame() {
          markStarted?.();
        },
      });
      await started;
      controller.abort(new Error("operator cancelled"));

      await expect(turn).rejects.toBeDefined();
      await expect(Promise.race([
        closed,
        new Promise((_, reject) => setTimeout(() => reject(new Error("socket did not close")), 2_000)),
      ])).resolves.toBeUndefined();
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error === undefined ? resolve() : reject(error)));
    }
  });

  it("streams integrity-bound artifacts and uses exact MCP App connection headers", async () => {
    const requests: Array<{ readonly url: string; readonly init?: RequestInit }> = [];
    const client = new OperatorClient({
      baseUrl: "http://127.0.0.1:1234/gui",
      apiKey: "secret",
      fetchImpl: (async (input, init) => {
        const url = String(input);
        requests.push({ url, ...(init === undefined ? {} : { init }) });
        if (url.includes("reply-artifacts")) {
          return new Response("ok", {
            headers: {
              "content-length": "2",
              "x-mono-agent-integrity-id": `sha256:${"a".repeat(64)}`,
            },
          });
        }
        if (url.endsWith("/requests")) {
          const body = JSON.parse(String(init?.body)) as { params?: { name?: string } };
          if (body.params?.name === "audit_incomplete") {
            return Response.json({
              error: {
                code: "app_audit_incomplete",
                message: "The tool ran; do not retry automatically.",
              },
            }, { status: 409 });
          }
          if (body.params?.name === "audit_failed") {
            return Response.json({
              error: { code: "app_audit_failed", message: "The action was not recorded." },
            }, { status: 507 });
          }
          return Response.json({ result: { refreshed: true } });
        }
        return Response.json({
          app: {
            type: "mcp_app",
            id: "invocation-1",
            invocationId: "invocation-1",
            connectionId: "connection-1",
            serverName: "widgets",
            toolName: "show_chart",
            resourceUri: "ui://widgets/chart",
            mediaType: "text/html;profile=mcp-app",
            protocolVersion: "2026-01-26",
          },
          html: "<!doctype html><p>chart</p>",
          connected: true,
        });
      }) as typeof fetch,
    });
    const attachment = {
      type: "attachment" as const,
      id: "part-1",
      reference: { scheme: "mono-agent-artifact" as const, id: "artifact-1" },
      name: "report.txt",
      mediaType: "text/plain",
      sizeBytes: 2,
      integrityId: `sha256:${"a".repeat(64)}`,
    };
    const artifact = await client.replyArtifact("web:thread/one", attachment);
    expect(await artifact.text()).toBe("ok");
    await expect(client.mcpAppResource("web:thread/one", "invocation-1", "connection-1"))
      .resolves.toMatchObject({ connected: true, app: { invocationId: "invocation-1" } });
    await expect(client.mcpAppRequest("web:thread/one", {
      invocationId: "invocation-1",
      connectionId: "connection-1",
      method: "tools/call",
      params: { name: "refresh_chart" },
      confirmed: true,
    })).resolves.toEqual({ refreshed: true });
    await expect(client.mcpAppRequest("web:thread/one", {
      invocationId: "invocation-1",
      connectionId: "connection-1",
      method: "tools/call",
      params: { name: "audit_incomplete" },
      confirmed: true,
    })).rejects.toMatchObject({
      code: "app_audit_incomplete",
      status: 409,
      message: expect.stringContaining("do not retry automatically"),
    });
    await expect(client.mcpAppRequest("web:thread/one", {
      invocationId: "invocation-1",
      connectionId: "connection-1",
      method: "tools/call",
      params: { name: "audit_failed" },
      confirmed: true,
    })).rejects.toMatchObject({ code: "app_audit_failed", status: 507 });

    expect(requests[0]?.init?.headers).toMatchObject({
      authorization: "Bearer secret",
      "x-mono-agent-integrity-id": attachment.integrityId,
    });
    expect(requests[1]?.init?.headers).toMatchObject({
      "x-mono-agent-mcp-connection-id": "connection-1",
    });
    expect(requests[2]?.init?.headers).toMatchObject({
      "x-mono-agent-mcp-connection-id": "connection-1",
    });
  });

  it("posts authenticated verbatim history with its stable idempotency key", async () => {
    let request: { url: string; init: RequestInit | undefined } | undefined;
    const client = new OperatorClient({
      baseUrl: "http://127.0.0.1:1234/gui",
      apiKey: "secret",
      fetchImpl: (async (input, init) => {
        request = { url: String(input), init };
        return Response.json({ recorded: true });
      }) as typeof fetch,
    });

    await client.recordVerbatim("web:notification-1", "Morning brief", "cron:daily:success");

    expect(request?.url).toBe("http://127.0.0.1:1234/gui/v1/conversations/web%3Anotification-1/verbatim");
    expect(request?.init).toMatchObject({
      method: "POST",
      redirect: "error",
      headers: {
        authorization: "Bearer secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({ text: "Morning brief", idempotencyKey: "cron:daily:success" }),
    });
  });

  it("distinguishes cancellation and incomplete streams", async () => {
    const cancelled = new OperatorClient({
      baseUrl: "http://127.0.0.1:1/gui",
      fetchImpl: (async () => new Response(`${JSON.stringify({ kind: "error", message: "stop", cancelled: true })}\n`, {
        headers: { "content-type": "application/x-ndjson" },
      })) as typeof fetch,
    });
    await expect(cancelled.turn(turnInput()))
      .rejects.toMatchObject({ code: "cancelled", cancelled: true });

    const incomplete = new OperatorClient({
      baseUrl: "http://127.0.0.1:1/gui",
      fetchImpl: (async () => new Response("", { headers: { "content-type": "application/x-ndjson" } })) as typeof fetch,
    });
    await expect(incomplete.turn(turnInput()))
      .rejects.toMatchObject({ code: "incomplete_operator_stream" });
  });

  it("rejects schema skew, oversized metadata, and non-NDJSON turn responses", async () => {
    const unsupported = new OperatorClient({
      baseUrl: "http://127.0.0.1:1/gui",
      fetchImpl: (async () => Response.json({ schema: 2 })) as typeof fetch,
    });
    await expect(unsupported.info()).rejects.toMatchObject({ code: "unsupported_operator_schema" });

    const oversized = new OperatorClient({
      baseUrl: "http://127.0.0.1:1/gui",
      fetchImpl: (async () => new Response("x".repeat(1024 * 1024 + 1))) as typeof fetch,
    });
    await expect(oversized.info()).rejects.toMatchObject({ code: "operator_info_too_large" });

    const wrongContentType = new OperatorClient({
      baseUrl: "http://127.0.0.1:1/gui",
      fetchImpl: (async () => Response.json({ kind: "finish", finalText: "wrong" })) as typeof fetch,
    });
    await expect(wrongContentType.turn(turnInput())).rejects.toMatchObject({ code: "invalid_operator_content_type" });
  });

  it("accepts old-agent frames above the new producer cap and enforces the legacy 8 MiB consumer boundary", async () => {
    const mixedVersionText = "x".repeat(300 * 1024);
    const mixedVersion = new OperatorClient({
      baseUrl: "http://127.0.0.1:1/gui",
      fetchImpl: (async () => new Response(`${JSON.stringify({ kind: "finish", finalText: mixedVersionText })}\n`, {
        headers: { "content-type": "application/x-ndjson" },
      })) as typeof fetch,
    });
    await expect(mixedVersion.turn(turnInput())).resolves.toMatchObject({ finalText: mixedVersionText });

    const unterminated = new OperatorClient({
      baseUrl: "http://127.0.0.1:1/gui",
      fetchImpl: (async () => new Response("x".repeat(8 * 1024 * 1024 + 1), {
        headers: { "content-type": "application/x-ndjson" },
      })) as typeof fetch,
    });
    await expect(unterminated.turn(turnInput())).rejects.toMatchObject({ code: "operator_frame_too_large" });

    const oversizedFinish = new OperatorClient({
      baseUrl: "http://127.0.0.1:1/gui",
      fetchImpl: (async () => new Response(`${JSON.stringify({ kind: "finish", finalText: "x".repeat(8 * 1024 * 1024) })}\n`, {
        headers: { "content-type": "application/x-ndjson" },
      })) as typeof fetch,
    });
    await expect(oversizedFinish.turn(turnInput())).rejects.toMatchObject({ code: "operator_frame_too_large" });

    const terminalWithoutNewline = new OperatorClient({
      baseUrl: "http://127.0.0.1:1/gui",
      fetchImpl: (async () => new Response(JSON.stringify({ kind: "finish", finalText: "done" }), {
        headers: { "content-type": "application/x-ndjson" },
      })) as typeof fetch,
    });
    await expect(terminalWithoutNewline.turn(turnInput())).resolves.toEqual({ finalText: "done" });
  });

  it("never follows redirects and reads only a bounded HTTP error prefix", async () => {
    let redirectMode: RequestInit["redirect"];
    const redirected = new OperatorClient({
      baseUrl: "http://127.0.0.1:1/gui",
      fetchImpl: (async (_input, init) => {
        redirectMode = init?.redirect;
        return new Response(null, { status: 307, headers: { location: "https://evil.example/steal" } });
      }) as typeof fetch,
    });
    await expect(redirected.info()).rejects.toMatchObject({ code: "agent_http_error" });
    expect(redirectMode).toBe("error");

    const hugeError = new OperatorClient({
      baseUrl: "http://127.0.0.1:1/gui",
      fetchImpl: (async () => new Response("sensitive".repeat(100_000), { status: 500 })) as typeof fetch,
    });
    const failure: unknown = await hugeError.info().then((): unknown => undefined, (error: unknown) => error);
    expect((failure as Error).message.length).toBeLessThan(400);
    expect(failure).toMatchObject({ code: "agent_http_error" });
  });

  it("bounds a hanging cancellation request", async () => {
    let cancelSignal: AbortSignal | undefined;
    const client = new OperatorClient({
      baseUrl: "http://127.0.0.1:1/gui",
      fetchImpl: (async (_input, init) => {
        cancelSignal = init?.signal ?? undefined;
        return await new Promise<Response>((_resolvePromise, reject) => {
          cancelSignal?.addEventListener("abort", () => reject(cancelSignal?.reason), { once: true });
        });
      }) as typeof fetch,
    });
    const startedAt = Date.now();
    await expect(client.cancel("conversation")).rejects.toBeDefined();
    expect(cancelSignal?.aborted).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(3_500);
  }, 5_000);
});


it.each([false, true])("validates usage projection at the HTTP boundary (refresh=%s)", async (refresh) => {
  const headers: Record<string, unknown>[] = [];
  let invalid = false;
  const client = new OperatorClient({ baseUrl: "http://127.0.0.1:1234/gui", apiKey: "fixture-key", fetchImpl: (async (_url, init) => {
    headers.push(init?.headers as Record<string, unknown>);
    return Response.json({ schema: "mono-agent.provider-usage.v1", providers: [], ...(invalid ? { account_id: "DROP" } : {}) });
  }) as typeof fetch });
  expect((await (refresh ? client.refreshProviderUsage() : client.providerUsage())).providers).toEqual([]);
  expect(JSON.stringify(headers)).toContain("fixture-key");
  invalid = true;
  await expect(refresh ? client.refreshProviderUsage() : client.providerUsage()).rejects.toThrow("Invalid provider usage projection");
});

it("negotiates and strictly bounds local quota history/clear without snapshot fallback", async () => {
  const range = { from: "2026-10-24T00:00:00.000Z", to: "2026-10-27T00:00:00.000Z", bucket: "day" as const, timeZone: "Europe/Berlin" };
  const history = { schema: "mono-agent.provider-usage-history.v1", ...range, retentionDays: 90, storage: "ready", providers: [] };
  const requests: Array<{ url: string; method: string | undefined }> = [];
  let response: unknown = history;
  const client = new OperatorClient({ baseUrl: "http://127.0.0.1:1234/gui", fetchImpl: (async (url, init) => {
    requests.push({ url: String(url), method: init?.method });
    if (String(url).endsWith("/v1/info")) return Response.json({ schema: 1, label: "Fictional agent", models: [], capabilities: { providerUsage: { version: 1, history: { version: 1, clear: true } } } });
    return Response.json(init?.method === "DELETE" ? {} : response);
  }) as typeof fetch });
  expect((await client.info()).supportsProviderUsageHistory).toBe(true);
  expect((await client.info()).supportsProviderUsageHistoryClear).toBe(true);
  expect(await client.providerUsageHistory(range)).toEqual(history);
  expect(requests.at(-1)?.url).toContain("timeZone=Europe%2FBerlin");
  await client.clearProviderUsageHistory("anthropic"); expect(requests.at(-1)).toMatchObject({ method: "DELETE", url: expect.stringContaining("provider=anthropic") });
  response = { ...history, accountId: "fictional-private-account" };
  await expect(client.providerUsageHistory(range)).rejects.toMatchObject({ code: "operator_provider_usage_history_invalid" });
  response = { ...history, extra: "x".repeat(2 * 1024 * 1024) };
  await expect(client.providerUsageHistory(range)).rejects.toMatchObject({ code: "operator_provider_usage_history_too_large" });
  expect(requests.every(r => r.url.includes("/provider-usage/history") || r.url.endsWith("/v1/info"))).toBe(true);
});
