import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, NOT_MODIFIED, parseThreadUsage, uploadContent, type ReplyAccessRefreshHandler } from "./api";
import { dataUsage, resetDataUsage } from "./data-usage";
import { agent, attachment, processJob } from "./test/fixtures";

class FakeXMLHttpRequest {
  static latest: FakeXMLHttpRequest;
  readonly headers = new Map<string, string>();
  readonly upload: { onprogress: ((event: ProgressEvent) => void) | null } = {
    onprogress: null,
  };
  responseType: XMLHttpRequestResponseType = "";
  response: unknown = null;
  status = 0;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  onload: (() => void) | null = null;
  method = "";
  url = "";
  body: Document | XMLHttpRequestBodyInit | null = null;
  aborted = false;

  constructor() {
    FakeXMLHttpRequest.latest = this;
  }

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string): void {
    this.headers.set(name.toLowerCase(), value);
  }

  send(body: Document | XMLHttpRequestBodyInit | null): void {
    this.body = body;
  }

  abort(): void {
    this.aborted = true;
    this.onabort?.();
  }
}

describe("uploadContent", () => {
  beforeEach(() => {
    vi.stubGlobal("XMLHttpRequest", FakeXMLHttpRequest);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uploads opaque bytes while preserving the declared MIME on the reservation", async () => {
    const reservation = attachment("upload one", {
      name: "notes.md",
      contentType: "text/markdown",
    });
    const file = new File(["hello"], "notes.md", { type: "text/markdown" });
    const onProgress = vi.fn();
    const result = uploadContent(reservation, file, onProgress);
    const xhr = FakeXMLHttpRequest.latest;

    expect(xhr.method).toBe("PUT");
    expect(xhr.url).toBe("/api/v1/uploads/upload%20one/content");
    expect(xhr.headers.get("content-type")).toBe("application/octet-stream");
    expect(xhr.headers.get("accept")).toBe("application/json");
    expect(xhr.body).toBe(file);

    // TEXT, because an upload's reply is one of the two bodies the meter has to
    // be able to count for itself where there is no resource timing.
    expect(xhr.responseType).toBe("text");
    const uploaded = { ...reservation, uploaded: true };
    const body = JSON.stringify({ attachment: uploaded });
    xhr.status = 200;
    xhr.response = body;
    resetDataUsage();
    xhr.onload?.();

    await expect(result).resolves.toEqual(uploaded);
    expect(onProgress).toHaveBeenLastCalledWith(100);
    expect(dataUsage().bytes).toBe(new TextEncoder().encode(body).byteLength);
  });

  it("aborts the XHR when its attachment context is disposed", async () => {
    const reservation = attachment("abort-me");
    const controller = new AbortController();
    const result = uploadContent(
      reservation,
      new File(["data"], "data.txt", { type: "text/plain" }),
      vi.fn(),
      controller.signal,
    );

    controller.abort();

    expect(FakeXMLHttpRequest.latest.aborted).toBe(true);
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("staged companion recovery", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  it("checks exact byte length by HEAD, without a cached response or download", async () => {
    const signal = new AbortController().signal;
    const request = vi.fn().mockResolvedValueOnce(new Response(null, { headers: { "content-length": "209715199" } }))
      .mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValueOnce(new Response(null));
    vi.stubGlobal("fetch", request);
    expect(await api.uploadAvailable("companion", 209715199, signal)).toBe(true);
    expect(request).toHaveBeenCalledWith("/api/v1/uploads/companion/content", { method: "HEAD", cache: "no-store", signal });
    expect(await api.uploadAvailable("missing", 12, signal)).toBe(false);
    await expect(api.uploadAvailable("unknown", 12, signal)).rejects.toThrow(/Retry/u);
  });
});

describe("turn overrides", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("omits model and effort when automatic provider defaults are selected", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ thread: {}, turn: { id: "turn", status: "running" } }), {
        status: 202,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await api.startTurn("thread", { text: "hello", model: undefined, effort: undefined });

    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({ text: "hello" });
  });

  it("sends quote metadata without rewriting the authored text", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ thread: {}, turn: { id: "turn", status: "running" } }), {
        status: 202,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await api.startTurn("thread", {
      text: "Follow up",
      quote: { text: "Selected response", messageId: "source-message" },
    });

    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({
      text: "Follow up",
      quote: { text: "Selected response", messageId: "source-message" },
    });
  });

  it("posts a live follow-up to the encoded thread route", async () => {
    const receipt = {
      disposition: "pending" as const,
      message: {
        id: "live-message",
        threadId: "thread/one",
        role: "user" as const,
        parts: [{ type: "text" as const, text: "Steer this run" }],
        attachments: [],
        createdAt: "2026-07-21T10:00:00.000Z",
        updatedAt: "2026-07-21T10:00:00.000Z",
        status: "complete" as const,
        liveInputStatus: "pending" as const,
      },
    };
    const fetchMock = vi.fn().mockImplementation(async () => Response.json(receipt, { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.liveInput("thread/one", "Steer this run")).resolves.toEqual(receipt);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/threads/thread%2Fone/live-input",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ text: "Steer this run" }),
      }),
    );
  });

  it("keeps Stop turn-only and sends Browser Off without a turn ID", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => Response.json({ stopped: true }));
    vi.stubGlobal("fetch", fetchMock);
    await api.stopAgentAccess("thread/one", "one", "browser");
    await api.stopAgentAccess("thread/one", "one", "computer");
    await api.browserOff("thread/one");
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body))).toEqual([
      { turnId: "one", capability: "browser" },
      { turnId: "one", capability: "computer" },
      { capability: "browser", off: true },
    ]);
  });

  it("posts and recovers one UUID-bearing submission through encoded routes", async () => {
    const receipt = {
      submissionId: "11111111-1111-4111-8111-111111111111",
      threadId: "thread/one",
      outcome: "turn" as const,
    };
    const fetchMock = vi.fn().mockImplementation(async () => Response.json(receipt, { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.submit("thread/one", receipt.submissionId, {
      text: "One send",
      quote: { text: "Context", messageId: "message-1" },
      attachmentIds: ["upload-1"],
    })).resolves.toEqual(receipt);
    await expect(api.submission("thread/one", receipt.submissionId)).resolves.toEqual(receipt);

    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/threads/thread%2Fone/composer-submissions");
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: "POST" });
    expect(JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body))).toEqual({
      submissionId: receipt.submissionId, browserMode: "off",
      text: "One send",
      quote: { text: "Context", messageId: "message-1" },
      attachmentIds: ["upload-1"],
    });
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      `/api/v1/threads/thread%2Fone/submissions/${receipt.submissionId}`,
    );
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
      headers: { Accept: "application/json" },
    });
  });
});

it("sends an empty, fenced browser check only to the selected agent", async () => {
  const fetchMock = vi.fn(async () => Response.json({ version: 1 }));
  vi.stubGlobal("fetch", fetchMock);
  try {
    const signal = new AbortController().signal;
    await api.browserReadiness("agent/one", "instance", signal);
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/agents/agent%2Fone/browser/check", {
      method: "POST", body: "{}", signal, redirect: "error", cache: "no-store",
      headers: { Accept: "application/json", "Content-Type": "application/json", "X-Mono-Browser-Instance": "instance" },
    });
  } finally { vi.unstubAllGlobals(); }
});

describe("agent run defaults", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses the encoded agent route for save and one-click revert", async () => {
    const updated = agent("agent/one", {
      runSettings: {
        config: { model: "provider/model" },
        override: { model: "provider/other", effort: "high" },
        effective: {
          model: "provider/other",
          modelSource: "override",
          effort: "high",
          effortSource: "override",
        },
      },
    });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ agent: updated }))
      .mockResolvedValueOnce(Response.json({ agent: agent("agent/one") }));
    vi.stubGlobal("fetch", fetchMock);

    await api.setAgentRunDefaults("agent/one", { model: "provider/other", effort: "high" });
    await api.clearAgentRunDefaults("agent/one");

    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/agents/agent%2Fone/run-defaults");
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: "PUT",
      body: JSON.stringify({ model: "provider/other", effort: "high" }),
    });
    expect(fetchMock.mock.calls[1]?.[0]).toBe("/api/v1/agents/agent%2Fone/run-defaults");
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ method: "DELETE" });
  });

  it("encodes run-preset stars and keeps an older server's absent field absent", async () => {
    const preset = { model: "atlas:swift", effort: null, context1M: false };
    const starred = agent("agent/one", { runPresets: [preset] });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ agent: starred }))
      .mockResolvedValueOnce(Response.json({ agent: agent("agent/one") }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.patchAgentRunPresets("agent/one", { action: "star", preset })).resolves.toMatchObject({ runPresets: [preset] });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/agents/agent%2Fone/run-presets");
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: "PATCH",
      body: JSON.stringify({ action: "star", preset }),
    });
    // An older console answers without the field; it is not turned into [].
    const old = await api.patchAgentRunPresets("agent/one", { action: "unstar", preset });
    expect(old).not.toHaveProperty("runPresets");
  });

  it("sends authored draft fields atomically with thread creation", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ thread: {} }, { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);

    await api.createThread("agent-one", { model: null, effort: "low" });

    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ sourceId: "agent-one", model: null, effort: "low" }),
    });
  });
});

describe("provider authentication", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends exact origin on reads and writes while returning only secret-free snapshots", async () => {
    const snapshot = {
      schema: "mono-agent.provider-auth-session.v1",
      id: "session-1", providerId: "opencode-go", authType: "api_key", strategy: "api_key_prompt", state: "succeeded",
      createdAt: "2026-09-06T12:00:00.000Z", updatedAt: "2026-09-06T12:00:01.000Z", expiresAt: "2026-09-06T12:20:00.000Z",
    };
    const fetchMock = vi.fn().mockResolvedValue(Response.json(snapshot));
    vi.stubGlobal("fetch", fetchMock);
    const secret = "PROVIDER_AUTH_SECRET_SENTINEL";

    const result = await api.submitProviderAuth("agent/one", "session/one", { promptId: "prompt-1", value: secret });

    expect(JSON.stringify(result)).not.toContain(secret);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/agents/agent%2Fone/provider-auth/sessions/session%2Fone/input",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "X-Mono-Agent-Web-Origin": window.location.origin }),
        body: JSON.stringify({ promptId: "prompt-1", value: secret }),
      }),
    );
  });

  it("starts, polls, and cancels an encoded live-check session", async () => {
    const snapshot = {
      schema: "mono-agent.provider-auth-check.v1",
      id: "check/one", state: "completed",
      createdAt: "2026-09-06T12:00:00.000Z", updatedAt: "2026-09-06T12:00:01.000Z", expiresAt: "2026-09-06T12:10:01.000Z",
      results: [],
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json(snapshot, { status: 201 }))
      .mockResolvedValueOnce(Response.json(snapshot))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.beginProviderAuthCheck("agent/one", "click-one")).resolves.toEqual(snapshot);
    await expect(api.providerAuthCheck("agent/one", "check/one")).resolves.toEqual(snapshot);
    await expect(api.cancelProviderAuthCheck("agent/one", "check/one")).resolves.toBeUndefined();
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      "/api/v1/agents/agent%2Fone/provider-auth/checks",
      "/api/v1/agents/agent%2Fone/provider-auth/checks/check%2Fone",
      "/api/v1/agents/agent%2Fone/provider-auth/checks/check%2Fone",
    ]);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      headers: expect.objectContaining({ "X-Mono-Agent-Web-Origin": window.location.origin }),
      body: JSON.stringify({ idempotencyKey: "click-one" }),
    });
    expect(fetchMock.mock.calls[2]?.[1]).toMatchObject({ method: "DELETE" });
  });
});

describe("cron Reply API", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("posts the exact captured identity with an exact-origin operation body", async () => {
    const receipt = { operationId: "one", messages: [] };
    const fetchMock = vi.fn().mockResolvedValue(Response.json(receipt, { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.cronReply("agent/one", "job/one", "run/one", {
      operationId: "11111111-1111-4111-8111-111111111111",
      snapshotKind: "detail",
    })).resolves.toEqual(receipt);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/agents/agent%2Fone/cron/jobs/job%2Fone/runs/run%2Fone/reply-threads",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "X-Mono-Agent-Web-Origin": window.location.origin }),
        body: JSON.stringify({
          operationId: "11111111-1111-4111-8111-111111111111",
          snapshotKind: "detail",
        }),
      }),
    );
  });

  it("retains a server-owned pending operation id from nested error details", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      error: {
        code: "cron_reply_pending",
        message: "A Reply is already pending.",
        details: {
          operationId: "77777777-7777-4777-8777-777777777777",
          pendingSince: "2026-09-10T18:03:36.024Z",
        },
      },
    }, { status: 409 })));

    await expect(api.cronReply("agent", "job", "run", {
      operationId: "88888888-8888-4888-8888-888888888888",
      snapshotKind: "summary",
    })).rejects.toMatchObject({
      code: "cron_reply_pending",
      details: {
        operationId: "77777777-7777-4777-8777-777777777777",
        pendingSince: "2026-09-10T18:03:36.024Z",
      },
    });
  });
});

describe("process-job API", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("requests only the encoded job bound beneath its thread", async () => {
    const job = processJob();
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ job }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.threadJob("thread/one", "job/two")).resolves.toEqual(job);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/threads/thread%2Fone/jobs/job%2Ftwo");
    expect(api).not.toHaveProperty("threadJobs");
  });
});

describe("AskUser API", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses one encoded thread route for polling and atomic answer submission", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ ask: { interactionId: "ask-test", status: "pending" } }))
      .mockResolvedValueOnce(Response.json({ accepted: true }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.pendingAsk("thread/one")).resolves.toMatchObject({ interactionId: "ask-test" });
    await expect(api.submitAsk("thread/one", "ask-test", [{
      questionId: "q0",
      selectedOptionIds: ["q0o0"],
    }])).resolves.toEqual({ accepted: true });

    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/threads/thread%2Fone/ask");
    expect(fetchMock.mock.calls[1]?.[0]).toBe("/api/v1/threads/thread%2Fone/ask");
    expect(JSON.parse(String((fetchMock.mock.calls[1]?.[1] as RequestInit).body))).toEqual({
      interactionId: "ask-test",
      answers: [{ questionId: "q0", selectedOptionIds: ["q0o0"] }],
    });
  });
});

describe("cron activity API", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("loads one selected run through its fully encoded detail route", async () => {
    const message = {
      id: "message-one",
      threadId: "cron-thread",
      role: "assistant",
      parts: [],
      attachments: [],
      createdAt: "2026-08-14T10:00:00.000Z",
      updatedAt: "2026-08-14T10:00:00.000Z",
      status: "complete",
    };
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ message }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.cronRun("agent/one", "daily:brief", "cron:daily/one"))
      .resolves.toEqual(message);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/v1/agents/agent%2Fone/cron/jobs/daily%3Abrief/runs/cron%3Adaily%2Fone",
    );
  });

  it("uses the existing redacted config and confirmed cron action routes", async () => {
    const confirmation = {
      kind: "confirmation_required" as const,
      confirmation: {
        token: "confirmation-token",
        expiresAt: "2026-08-14T10:01:00.000Z",
        message: "Confirm this action.",
      },
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({
        configView: { id: "cron", label: "Cron", status: "active", fields: [] },
      }))
      .mockResolvedValueOnce(Response.json(confirmation, { status: 428 }))
      .mockResolvedValueOnce(Response.json(confirmation, { status: 428 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.cronConfigView("agent/one")).resolves.toMatchObject({ id: "cron" });
    await expect(api.cronRunNow("agent/one", "daily:brief", "run-key"))
      .resolves.toEqual(confirmation);
    await expect(api.cronSetEnabled("agent/one", "daily:brief", false, "toggle-key"))
      .resolves.toEqual(confirmation);

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/v1/agents/agent%2Fone/cron/config-view",
      "/api/v1/agents/agent%2Fone/cron/jobs/daily%3Abrief/run",
      "/api/v1/agents/agent%2Fone/cron/jobs/daily%3Abrief/effective-enabled",
    ]);
    for (const [, init] of fetchMock.mock.calls.slice(1)) {
      expect(init).toMatchObject({
        method: "POST",
        headers: expect.objectContaining({ "X-Mono-Agent-Web-Origin": window.location.origin }),
      });
    }
  });
});

describe("push subscription API", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("binds the secret-free status read to the current browser origin", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({
      subscription: { id: "subscription/one", state: "active", keyFingerprint: "fingerprint" },
    }));
    vi.stubGlobal("fetch", fetchMock);

    await api.pushSubscription("subscription/one");

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/push/subscriptions/subscription%2Fone",
      expect.objectContaining({
        headers: expect.objectContaining({ "X-Mono-Agent-Web-Origin": window.location.origin }),
      }),
    );
  });

  it("registers a rotated browser subscription with an exact-origin replacement claim", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({
      subscription: { id: "subscription-two", state: "active", keyFingerprint: "fingerprint" },
    }, { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    const subscription = {
      endpoint: "https://push.example.test/send/new",
      expirationTime: null,
      toJSON: () => ({
        endpoint: "https://push.example.test/send/new",
        expirationTime: null,
        keys: { p256dh: "public-key", auth: "auth-secret" },
      }),
    } as unknown as PushSubscription;

    await api.registerPushSubscription(subscription, "subscription-one");

    expect(fetchMock).toHaveBeenCalledWith("/api/v1/push/subscriptions", expect.objectContaining({
      method: "PUT",
      headers: expect.objectContaining({ "X-Mono-Agent-Web-Origin": window.location.origin }),
    }));
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({
      endpoint: "https://push.example.test/send/new",
      expirationTime: null,
      keys: { p256dh: "public-key", auth: "auth-secret" },
      previousSubscriptionId: "subscription-one",
    });
  });
});

describe("agent favorites", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("patches the desired pin state using the encoded stable source id", async () => {
    const pinned = agent("alpha/one", { pinned: true });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ agent: pinned }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.patchAgent("alpha/one", true)).resolves.toEqual(pinned);

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/agents/alpha%2Fone",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ pinned: true }),
      }),
    );
  });
});

describe("reload-safe restart API", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("uses same-origin source/part routes and reads web-owned operation status", async () => {
    const operation = { id: "web-op", sourceId: "agent/one", stage: "restarting",
      requestedAt: "2026-09-23T10:00:00Z", deadline: "2026-09-23T10:02:00Z" };
    const fetchMock = vi.fn().mockImplementation((url: string) => Promise.resolve(Response.json(
      url.endsWith("/restart") && !url.includes("/parts/") && !fetchMock.mock.calls.at(-1)?.[1]?.method
        ? { operation } : operation,
    )));
    vi.stubGlobal("fetch", fetchMock);
    await expect(api.requestAgentRestart("agent/one")).resolves.toEqual(operation);
    await expect(api.restartFromProposal("thread/one", "message#one", "part:one")).resolves.toEqual(operation);
    await expect(api.restartStatus("agent/one", "web-op")).resolves.toEqual(operation);
    await expect(api.latestAgentRestart("agent/one")).resolves.toEqual(operation);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/v1/agents/agent%2Fone/restart",
      "/api/v1/threads/thread%2Fone/messages/message%23one/parts/part%3Aone/restart",
      "/api/v1/agents/agent%2Fone/restart/web-op",
      "/api/v1/agents/agent%2Fone/restart",
    ]);
    for (const [, init] of fetchMock.mock.calls) {
      expect(init.headers).toMatchObject({ "X-Mono-Agent-Web-Origin": window.location.origin });
    }
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe("{}");
    expect(fetchMock.mock.calls[1]?.[1]?.body).toBe("{}");
  });
});

describe("short-lived reply access", () => {
  const staleResourceUrl = "/api/v1/threads/thread-one/messages/message-one/mcp-apps/app-one?expires=1000000000&token=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const staleBridgeUrl = "/api/v1/threads/thread-one/messages/message-one/mcp-apps/app-one/requests?expires=1000000000&token=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const freshResourceUrl = "/api/v1/threads/thread-one/messages/message-one/mcp-apps/app-one?expires=2000000000&token=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const freshBridgeUrl = "/api/v1/threads/thread-one/messages/message-one/mcp-apps/app-one/requests?expires=2000000000&token=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const appPart = {
    type: "mcp_app" as const,
    id: "app-one",
    invocationId: "app-one",
    connectionId: "connection-one",
    serverName: "widgets",
    toolName: "show_chart",
    resourceUri: "ui://widgets/chart",
    mediaType: "text/html;profile=mcp-app" as const,
    protocolVersion: "2026-01-26" as const,
    resourceUrl: freshResourceUrl,
    bridgeUrl: freshBridgeUrl,
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("adopts an authentic MCP refresh so later resource and bridge requests skip stale URLs", async () => {
    const resource = { app: appPart, html: "<!doctype html><p>ready</p>", connected: true };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ error: { code: "reply_access_expired", message: "Expired." } }, { status: 410 }))
      .mockResolvedValueOnce(Response.json({ part: appPart }))
      .mockResolvedValueOnce(Response.json(resource))
      .mockResolvedValueOnce(Response.json({ result: { contents: [] } }));
    vi.stubGlobal("fetch", fetchMock);

    let access = { resourceUrl: staleResourceUrl, bridgeUrl: staleBridgeUrl };
    const adopt = vi.fn((part: Parameters<ReplyAccessRefreshHandler<"mcp_app">>[0]) => {
      if (part.resourceUrl === undefined || part.bridgeUrl === undefined) {
        throw new Error("Expected refreshed MCP App access.");
      }
      access = { resourceUrl: part.resourceUrl, bridgeUrl: part.bridgeUrl };
    });
    await expect(api.mcpAppResource(access.resourceUrl, undefined, adopt)).resolves.toEqual(resource);
    await expect(api.mcpAppRequest(
      access.bridgeUrl,
      "resources/read",
      { uri: "ui://widgets/data" },
      false,
      undefined,
      adopt,
    )).resolves.toEqual({ contents: [] });

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(adopt).toHaveBeenCalledTimes(1);
    expect(adopt).toHaveBeenCalledWith(appPart);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      "/api/v1/threads/thread-one/messages/message-one/mcp-apps/app-one/access",
    );
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
      method: "POST",
      headers: expect.objectContaining({ "X-Mono-Agent-Web-Origin": window.location.origin }),
    });
    expect(fetchMock.mock.calls[2]?.[0]).toBe(freshResourceUrl);
    expect(fetchMock.mock.calls[3]?.[0]).toBe(freshBridgeUrl);
  });

  it("retries an expired MCP bridge mutation at most once", async () => {
    const expired = () => Response.json(
      { error: { code: "reply_access_expired", message: "Expired." } },
      { status: 410 },
    );
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(expired())
      .mockResolvedValueOnce(Response.json({ part: appPart }))
      .mockResolvedValueOnce(expired());
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.mcpAppRequest(
      staleBridgeUrl,
      "tools/call",
      { name: "refresh_chart" },
      true,
    )).rejects.toMatchObject({ code: "reply_access_expired", status: 410 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[2]?.[0]).toBe(freshBridgeUrl);
    expect(JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body)))
      .toEqual(JSON.parse(String((fetchMock.mock.calls[2]?.[1] as RequestInit).body)));
  });

  it("coalesces concurrent access refreshes for one MCP App generation", async () => {
    let resolveAccess!: (response: Response) => void;
    const accessResponse = new Promise<Response>((resolve) => {
      resolveAccess = resolve;
    });
    const fetchMock = vi.fn((input: string | URL | Request): Promise<Response> => {
      const url = String(input);
      if (url.endsWith("/access")) return accessResponse;
      if (url.includes("expires=1000000000")) {
        return Promise.resolve(Response.json(
          { error: { code: "reply_access_expired", message: "Expired." } },
          { status: 410 },
        ));
      }
      return Promise.resolve(Response.json({ result: { contents: [] } }));
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const leftAdopt = vi.fn();
    const rightAdopt = vi.fn();

    const left = api.mcpAppRequest(
      staleBridgeUrl,
      "resources/read",
      { uri: "ui://widgets/left" },
      false,
      controller.signal,
      leftAdopt,
    );
    const right = api.mcpAppRequest(
      staleBridgeUrl,
      "resources/read",
      { uri: "ui://widgets/right" },
      false,
      controller.signal,
      rightAdopt,
    );
    await vi.waitFor(() => {
      expect(fetchMock.mock.calls.filter((call) => String(call[0]).endsWith("/access"))).toHaveLength(1);
    });
    resolveAccess(Response.json({ part: appPart }));

    await expect(Promise.all([left, right])).resolves.toEqual([{ contents: [] }, { contents: [] }]);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(leftAdopt).toHaveBeenCalledTimes(1);
    expect(rightAdopt).toHaveBeenCalledTimes(1);
  });

  it("does not refresh forged or unknown reply capabilities", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({ error: { code: "reply_part_not_found", message: "Not found." } }, { status: 404 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.mcpAppResource(staleResourceUrl)).rejects.toMatchObject({
      code: "reply_part_not_found",
      status: 404,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("refreshes an authentic expired attachment once without carrying stale query data forward", async () => {
    const staleContentUrl = "/api/v1/threads/thread-one/messages/message-one/reply-attachments/file-one/content?expires=1000000000&token=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const fresh = {
      type: "attachment" as const,
      id: "file-one",
      artifactId: "artifact-one",
      name: "report.txt",
      mediaType: "text/plain",
      sizeBytes: 6,
      integrityId: `sha256:${"a".repeat(64)}`,
      contentUrl: "/api/v1/threads/thread-one/messages/message-one/reply-attachments/file-one/content?expires=2000000000&token=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json(
        { error: { code: "reply_access_expired", message: "Expired." } },
        { status: 410 },
      ))
      .mockResolvedValueOnce(Response.json({ part: fresh }))
      .mockResolvedValueOnce(new Response("report", {
        headers: {
          "content-length": "6",
          "x-mono-agent-integrity-id": fresh.integrityId,
        },
      }))
      .mockResolvedValueOnce(new Response("report", {
        headers: {
          "content-length": "6",
          "x-mono-agent-integrity-id": fresh.integrityId,
        },
      }));
    vi.stubGlobal("fetch", fetchMock);

    let contentUrl = staleContentUrl;
    const adopt = vi.fn((part: Parameters<ReplyAccessRefreshHandler<"attachment">>[0]) => {
      if (part.contentUrl === undefined) throw new Error("Expected refreshed attachment access.");
      contentUrl = part.contentUrl;
    });
    const response = await api.replyAttachmentContent(contentUrl, undefined, adopt);
    await expect(response.text()).resolves.toBe("report");
    await expect((await api.replyAttachmentContent(contentUrl, undefined, adopt)).text()).resolves.toBe("report");
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(adopt).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      "/api/v1/threads/thread-one/messages/message-one/reply-attachments/file-one/access",
    );
    expect(String(fetchMock.mock.calls[1]?.[0])).not.toContain("expires=");
    expect(String(fetchMock.mock.calls[1]?.[0])).not.toContain("token=");
    expect(fetchMock.mock.calls[2]?.[0]).toBe(fresh.contentUrl);
    expect(fetchMock.mock.calls[3]?.[0]).toBe(fresh.contentUrl);
  });

  it("rejects cross-message companion capabilities before adoption or retry", async () => {
    const crossMessagePart = {
      ...appPart,
      resourceUrl: freshResourceUrl.replace("message-one", "message-two"),
      bridgeUrl: freshBridgeUrl.replace("message-one", "message-two"),
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json(
        { error: { code: "reply_access_expired", message: "Expired." } },
        { status: 410 },
      ))
      .mockResolvedValueOnce(Response.json({ part: crossMessagePart }));
    vi.stubGlobal("fetch", fetchMock);
    const adopt = vi.fn();

    await expect(api.mcpAppResource(staleResourceUrl, undefined, adopt))
      .rejects.toThrow("binding changed");
    expect(adopt).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects an incomplete MCP capability pair before adoption or retry", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json(
        { error: { code: "reply_access_expired", message: "Expired." } },
        { status: 410 },
      ))
      .mockResolvedValueOnce(Response.json({
        part: { ...appPart, bridgeUrl: undefined },
      }));
    vi.stubGlobal("fetch", fetchMock);
    const adopt = vi.fn();

    await expect(api.mcpAppResource(staleResourceUrl, undefined, adopt))
      .rejects.toThrow("incomplete private endpoints");
    expect(adopt).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps concurrent MCP App instance refreshes bound to their own message and part", async () => {
    const requestCounts = new Map<string, number>();
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      requestCounts.set(url, (requestCounts.get(url) ?? 0) + 1);
      const match = /threads\/(thread-[ab])\/messages\/(message-[ab])\/mcp-apps\/(app-[ab])/u.exec(url);
      if (match === null) return Response.json({ error: { code: "reply_part_not_found" } }, { status: 404 });
      const [, threadId, messageId, appId] = match;
      const base = `/api/v1/threads/${threadId}/messages/${messageId}/mcp-apps/${appId}`;
      if (url.endsWith("/access")) {
        return Response.json({
          part: {
            ...appPart,
            id: appId,
            invocationId: appId,
            connectionId: `connection-${appId}`,
            resourceUri: `ui://widgets/${appId}`,
            resourceUrl: `${base}?expires=2000000000&token=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb`,
            bridgeUrl: `${base}/requests?expires=2000000000&token=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb`,
          },
        });
      }
      if (url.includes("expires=1000000000")) {
        return Response.json({ error: { code: "reply_access_expired", message: "Expired." } }, { status: 410 });
      }
      return Response.json({
        app: {
          ...appPart,
          id: appId,
          invocationId: appId,
          connectionId: `connection-${appId}`,
          resourceUri: `ui://widgets/${appId}`,
        },
        html: `<!doctype html><p>${appId}</p>`,
        connected: true,
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const stale = (suffix: "a" | "b") =>
      `/api/v1/threads/thread-${suffix}/messages/message-${suffix}/mcp-apps/app-${suffix}?expires=1000000000&token=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`;
    const leftAdopt = vi.fn();
    const rightAdopt = vi.fn();
    const [left, right] = await Promise.all([
      api.mcpAppResource(stale("a"), undefined, leftAdopt),
      api.mcpAppResource(stale("b"), undefined, rightAdopt),
    ]);
    expect(left.app.invocationId).toBe("app-a");
    expect(right.app.invocationId).toBe("app-b");
    expect(leftAdopt).toHaveBeenCalledWith(expect.objectContaining({ id: "app-a", invocationId: "app-a" }));
    expect(leftAdopt).not.toHaveBeenCalledWith(expect.objectContaining({ id: "app-b" }));
    expect(rightAdopt).toHaveBeenCalledWith(expect.objectContaining({ id: "app-b", invocationId: "app-b" }));
    expect(rightAdopt).not.toHaveBeenCalledWith(expect.objectContaining({ id: "app-a" }));
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect([...requestCounts.keys()].filter((url) => url.endsWith("/access"))).toEqual(expect.arrayContaining([
      "/api/v1/threads/thread-a/messages/message-a/mcp-apps/app-a/access",
      "/api/v1/threads/thread-b/messages/message-b/mcp-apps/app-b/access",
    ]));
  });
});

describe("listing requests", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("asks for one sidebar page rather than the whole bucket", async () => {
    const fetchMock = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) =>
      Promise.resolve(Response.json({ threads: [] })));
    vi.stubGlobal("fetch", fetchMock);

    await api.threads("agent/one", false);
    expect(fetchMock.mock.calls[0]?.[0])
      .toBe("/api/v1/threads?sourceId=agent%2Fone&archived=false&limit=50&scope=chats");

    await api.threads("agent/one", true, "cursor-1", undefined, 200);
    expect(fetchMock.mock.calls[1]?.[0])
      .toBe("/api/v1/threads?sourceId=agent%2Fone&archived=true&limit=200&scope=chats&before=cursor-1");

    await api.searchThreads("agent/one", "daily report");
    expect(fetchMock.mock.calls[2]?.[0])
      .toBe("/api/v1/threads/search?sourceId=agent%2Fone&q=daily+report&scope=chats");
  });

  it("asks for what is running fleet-wide with no scope of its own", async () => {
    const fetchMock = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) =>
      Promise.resolve(Response.json({
        threads: [], total: 0, truncated: false, runningCounts: { "agent-one": 0 },
      })));
    vi.stubGlobal("fetch", fetchMock);

    const controller = new AbortController();
    const listing = await api.activeThreads(controller.signal);
    // A FIXED route: no source id, no bucket, no cursor. A console that could
    // parameterise this would walk it on every event, which is the cost the
    // listing exists to avoid.
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/threads/active");
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
    expect(listing).toEqual({
      threads: [], total: 0, truncated: false, runningCounts: { "agent-one": 0 },
    });
  });

  it("sends a bootstrap scope only when one is asked for", async () => {
    const fetchMock = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) =>
      Promise.resolve(Response.json({ version: 1 })));
    vi.stubGlobal("fetch", fetchMock);

    await api.bootstrap();
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/bootstrap");

    await api.bootstrap(undefined, {
      sourceId: "agent/one",
      archived: false,
      limit: 50,
      scope: "chats",
    });
    expect(fetchMock.mock.calls[1]?.[0])
      .toBe("/api/v1/bootstrap?sourceId=agent%2Fone&archived=false&limit=50&scope=chats");
  });
});

describe("conversation branches", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps carried context out of caches and posts only the explicit action payload", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => Response.json({ thread: { id: "child" } }));
    vi.stubGlobal("fetch", fetchMock);
    const signal = new AbortController().signal;
    await api.branchContext("a/b", signal);
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/threads/a%2Fb/branch/context", expect.objectContaining({ signal, cache: "no-store" }));
    await api.branchAction("a/b", { kind: "create", anchorMessageId: "fork" }, signal);
    await api.branchAction("child", { kind: "retry", mode: "transcript" }, signal);
    await api.branchAction("child", { kind: "task", action: "cancel" }, signal);
    expect(fetchMock.mock.calls.slice(1).map(([url, init]) => [url, init.method, JSON.parse(init.body)])).toEqual([
      ["/api/v1/threads/a%2Fb/branches", "POST", { anchorMessageId: "fork" }],
      ["/api/v1/threads/child/branch/retry", "POST", { mode: "transcript" }],
      ["/api/v1/threads/child/branch/task", "POST", { action: "cancel" }],
    ]);
  });
});

describe("conditional conversation reads", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("carries the validator a read answered with, so the next one can quote it", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json(
      { thread: { id: "thread-one" }, messages: [] },
      { headers: { ETag: 'W/"abc"' } },
    ));
    vi.stubGlobal("fetch", fetchMock);

    const read = await api.thread("thread/one");

    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/threads/thread%2Fone");
    expect(new Headers((fetchMock.mock.calls[0]?.[1] as RequestInit).headers).has("If-None-Match"))
      .toBe(false);
    expect(read).toMatchObject({ thread: { id: "thread-one" }, etag: 'W/"abc"' });
  });

  it("quotes a held validator and reads a 304 as an answer, not a failure", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 304 }));
    vi.stubGlobal("fetch", fetchMock);

    const answer = await api.threadIfChanged("thread/one", 'W/"abc"');

    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/threads/thread%2Fone");
    expect(new Headers((fetchMock.mock.calls[0]?.[1] as RequestInit).headers).get("If-None-Match"))
      .toBe('W/"abc"');
    expect(answer).toBe(NOT_MODIFIED);
  });

  it("takes the new validator when a conditional read answers with a transcript", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json(
      { thread: { id: "thread-one" }, messages: [{ id: "m1" }] },
      { headers: { ETag: 'W/"def"' } },
    ));
    vi.stubGlobal("fetch", fetchMock);

    const answer = await api.threadIfChanged("thread/one", 'W/"abc"');

    expect(answer).not.toBe(NOT_MODIFIED);
    expect(answer).toMatchObject({ thread: { id: "thread-one" }, etag: 'W/"def"' });
  });

  it("keeps a 304 an answer only for a read", async () => {
    // A write is never conditional here, so a 304 on one is a server that did
    // something else -- reported, never read as a silent success.
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 304 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.patchThread("thread/one", { title: "renamed" })).rejects.toMatchObject({
      status: 304,
    });
  });

  it("still reports a refusal a conditional read provoked", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({ error: { code: "thread_not_found", message: "Gone." } }, { status: 404 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.threadIfChanged("thread/one", 'W/"abc"')).rejects.toMatchObject({
      status: 404,
      code: "thread_not_found",
    });
  });
});

describe("the session byte meter", () => {
  beforeEach(() => {
    resetDataUsage();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetDataUsage();
  });

  it("counts every read and every write against the session total", async () => {
    const body = JSON.stringify({ thread: { id: "thread-one" } });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(body, {
        headers: { "content-type": "application/json", "content-length": "48" },
      }))
      .mockResolvedValueOnce(Response.json({ thread: { id: "thread-one" } }));
    vi.stubGlobal("fetch", fetchMock);

    await api.thread("thread-one");
    // Declared: that is what crossed the link, however long the JSON decodes to.
    expect(dataUsage().bytes).toBe(48);

    await api.patchThread("thread-one", { title: "renamed" });
    // Undeclared: the decoded body is the honest floor rather than nothing.
    expect(dataUsage().bytes).toBe(48 + new TextEncoder().encode(
      JSON.stringify({ thread: { id: "thread-one" } }),
    ).byteLength);
  });

  it("charges a conditional read that answered 304 nothing at all", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 304 }));
    vi.stubGlobal("fetch", fetchMock);

    await api.threadIfChanged("thread-one", 'W/"abc"');

    // The cheapest answer the server can give has to read as the cheapest one.
    expect(dataUsage().bytes).toBe(0);
  });
});


describe("manual usage refresh boundary", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("uses an explicit same-origin POST and strictly parses the usage projection", async () => {
    const fetchMock = vi.fn(async () => Response.json({ schema: "mono-agent.provider-usage.v1", providers: [] }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await api.refreshProviderUsage("agent one")).toEqual({ schema: "mono-agent.provider-usage.v1", providers: [] });
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/agents/agent%20one/provider-usage/refresh", expect.objectContaining({
      method: "POST", body: "{}", headers: expect.objectContaining({ "X-Mono-Agent-Web-Origin": window.location.origin }),
    }));
    fetchMock.mockResolvedValueOnce(Response.json({ schema: "mono-agent.provider-usage.v1", providers: [], account_id: "DROP" }));
    await expect(api.refreshProviderUsage("agent one")).rejects.toThrow("Invalid provider usage projection");
  });
});

describe("standalone Copilot projection parser", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("accepts Copilot and rejects unknown windows/providers and vendor data", async () => {
    const copilot = { providerId: "github-copilot", label: "GitHub Copilot", plan: "Individual", fetchedAt: "2026-09-15T12:00:00.000Z", stale: false,
      windows: [{ kind: "credits", label: "Credits", usedPercent: 42.1, periodMs: 2592000000 }] };
    const snapshot = { schema: "mono-agent.provider-usage.v1", providers: [copilot] };
    const fetchMock = vi.fn(async () => Response.json(snapshot)); vi.stubGlobal("fetch", fetchMock);
    expect(await api.providerUsage("agent")).toEqual(snapshot);
    expect(await api.refreshProviderUsage("agent")).toEqual(snapshot);
    for (const patch of [{ providerId: "copilot" }, { token: "SECRET" }, { windows: [{ ...copilot.windows[0], kind: "spend" }] }, { windows: [{ ...copilot.windows[0], kind: "monthly", label: "Monthly" }] }]) {
      fetchMock.mockResolvedValueOnce(Response.json({ ...snapshot, providers: [{ ...copilot, ...patch }] }));
      await expect(api.providerUsage("agent")).rejects.toThrow("Invalid provider usage projection");
    }
  });
});

describe("conversation usage validator", () => {
  const response = { total: { tokens: { input: 5, cacheRead: 2, cacheWrite: 0, output: 3 }, costUsd: 0 },
    subagents: { runs: 1, tokensPartial: true, costUsd: 0 },
    byModel: [{ model: "atlas/standard", costUsd: 0 }], computedAt: "2026-01-01T00:00:00.000Z" };
  it("accepts a priced zero and optional partials", () => {
    expect(parseThreadUsage(response)).toEqual(response);
    expect(parseThreadUsage({ ...response, settledAssistantTurns: 0 }).settledAssistantTurns).toBe(0);
    expect(parseThreadUsage({ ...response, subagents: { ...response.subagents, runsWithTokens: 0 } }).subagents?.runsWithTokens).toBe(0);
  });
  it("rejects invalid figures, dates and shapes", () => {
    expect(() => parseThreadUsage({ ...response, total: { costUsd: -1 } })).toThrow();
    expect(() => parseThreadUsage({ ...response, byModel: [{}], computedAt: "unknown" })).toThrow();
    expect(() => parseThreadUsage({ ...response, subagents: { runs: 0 } })).toThrow();
    expect(() => parseThreadUsage({ ...response, settledAssistantTurns: -1 })).toThrow();
    expect(() => parseThreadUsage({ ...response, subagents: { ...response.subagents, runsWithTokens: 2 } })).toThrow();
    expect(() => parseThreadUsage({ ...response, total: { tokens: { ...response.total.tokens, input: NaN } } })).toThrow();
  });
});

it("validates optional compaction usage before it can reach ContextDisplay", () => {
  const base = { total: {}, byModel: [], computedAt: "2026-01-01T00:00:00Z" };
  const compaction = { requests: 1, requestsWithUsage: 0, costPartial: true };
  expect(parseThreadUsage({ ...base, compaction }).compaction).toEqual(compaction);
  for (const invalid of [[], { ...compaction, costUsd: {} }, { ...compaction, requests: 0 },
    { ...compaction, requests: 1.5 }, { ...compaction, requestsWithUsage: 2 }, { ...compaction, requestsWithUsage: -1 },
    { ...compaction, requestsWithUsage: 0.5 }, { ...compaction, tokens: { input: 1.5, output: 0, cacheRead: 0, cacheWrite: 0 } }]) {
    expect(() => parseThreadUsage({ ...base, compaction: invalid })).toThrow("Invalid conversation usage response");
  }
});

it("normalizes unknown usage without treating unmarked omissions as free", () => {
  const base = { byModel: [], computedAt: "2026-01-01T00:00:00Z" };
  expect(parseThreadUsage({ ...base, total: { costUnknown: true, knownCostUsd: 2 } }).total)
    .toMatchObject({ costUsd: null, knownCostUsd: 2 });
  expect(parseThreadUsage({ ...base, total: {} }).total.costUsd).toBeUndefined();
  expect(() => parseThreadUsage({ ...base, total: { costUnknown: false } })).toThrow();
  expect(() => parseThreadUsage({ ...base, total: { costUnknown: true, knownCostUsd: -1 } })).toThrow();
});

it("validates and rehydrates the upkeep slice without treating unknown spend as zero", async () => {
  const { parseThreadUsage } = await import("./api");
  const usage = { total: { costUnknown: true, knownCostUsd: 0.01 }, upkeep: { operations: 1, costUnknown: true, knownCostUsd: 0 }, byModel: [{ model: "fictional:extractor", costUnknown: true }], computedAt: "2026-05-17T10:00:00Z" };
  expect(parseThreadUsage(usage).upkeep).toMatchObject({ costUsd: null, knownCostUsd: 0, operations: 1 });
  for (const invalid of [{ operations: -1 }, { operations: 1.2 }, { operations: 1, costUsd: -0.01 }, { operations: 1, tokensPartial: false }]) expect(() => parseThreadUsage({ ...usage, upkeep: invalid })).toThrow();
});


describe("capability setup reads", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("sends exact origin and preserves the caller abort signal", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ cards: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    await api.capabilitySetup("garden agent", controller.signal);
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/agents/garden%20agent/capabilities", expect.objectContaining({
      signal: controller.signal, headers: expect.objectContaining({ "X-Mono-Agent-Web-Origin": window.location.origin }),
    }));
  });
});


it("aborts both managed settings mutations at the fallback bound without AbortSignal.timeout", async () => {
  vi.useFakeTimers();
  const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, "timeout");
  Object.defineProperty(AbortSignal, "timeout", { configurable: true, value: undefined });
  const fetchMock = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
  }));
  vi.stubGlobal("fetch", fetchMock);
  try {
    const saving = api.saveAndRestartSettings("fixture", { version: 1, revision: "fixture", expiresAt: "2026-03-01T10:00:00Z", process: { pid: 7, startedAt: "2026-03-01T09:00:00Z" }, receipt: "fixture", confirmed: true });
    const restoring = api.restoreAndRestartSettings("fixture", "operation", "fixture");
    const settled = Promise.allSettled([saving, restoring]);
    await vi.advanceTimersByTimeAsync(44_999);
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init.method, init.signal?.aborted])).toEqual([
      ["/api/v1/agents/fixture/agent-settings/save-and-restart", "POST", false],
      ["/api/v1/agents/fixture/agent-settings/operations/operation/restore", "POST", false],
    ]);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock.mock.calls.every(([, init]) => init.signal?.aborted)).toBe(true);
    expect((await settled).map(({ status }) => status)).toEqual(["rejected", "rejected"]);
  } finally {
    if (descriptor !== undefined) Object.defineProperty(AbortSignal, "timeout", descriptor);
    else Reflect.deleteProperty(AbortSignal, "timeout");
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

describe("Scheduled jobs negotiation", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const process = { pid: 4242, startedAt: "2030-01-02T12:00:00.000Z" };
  const revision = "a".repeat(64);
  const headerOf = (init: RequestInit | undefined) => new Headers(init?.headers).get("X-Mono-Agent-Settings-Cron");

  it("sends the Cron header on every v2 read, Preview and restore, never on Save", async () => {
    const blocked = { version: 2, process, revision, intent: "edit", kind: "blocked", changes: [], basicChanges: [], warnings: [], basicIssues: [], effects: [], issues: [{ code: "candidate-invalid" }] };
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => new Response(JSON.stringify(url.endsWith("/preview") ? blocked : url.endsWith("/restore-preview") ? { status: "unavailable", reason: "busy" }
      : url.endsWith("/restore") ? { result: { status: "unavailable", reason: "busy" }, operation: null } : url.endsWith("/save") ? { version: 2, process, revision, kind: "saved" } : {}),
      { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    await api.previewAgentSettingsV2("agent-one", { version: 2, process, revision, groups: ["cron"], intent: { kind: "undo" } });
    await api.previewRestoreSettingsV2("agent-one", "operation-one");
    await api.restoreAndRestartSettings("agent-one", "operation-one", "b".repeat(64), 2);
    await api.agentSettingsV2("agent-one", "cron").catch(() => undefined);
    await api.saveAgentSettingsV2("agent-one", { version: 2, process, receipt: "c".repeat(64), confirmed: true }).catch(() => undefined);
    const sent = fetchMock.mock.calls.map(([url, init]) => [String(url).split("/").slice(-1)[0], headerOf(init)]);
    expect(sent).toEqual([["preview", "1"], ["restore-preview", "1"], ["restore", "1"], ["cron", "1"], ["save", null]]);
  });
});

describe("Webhook endpoints negotiation", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const process = { pid: 4242, startedAt: "2030-01-02T12:00:00.000Z" };
  const revision = "a".repeat(64);
  const headerOf = (init: RequestInit | undefined) => new Headers(init?.headers).get("X-Mono-Agent-Settings-Webhook-Endpoints");

  it("sends the endpoints header on every v2 read, Preview and restore, never on Save, and restores the group", async () => {
    const blocked = { version: 2, process, revision, intent: "edit", kind: "blocked", changes: [], basicChanges: [], warnings: [], basicIssues: [], effects: [], issues: [{ code: "candidate-invalid" }] };
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => new Response(JSON.stringify(url.endsWith("/preview") ? blocked : url.endsWith("/restore-preview") ? { status: "unavailable", reason: "busy" }
      : url.endsWith("/restore") ? { result: { status: "unavailable", reason: "busy" }, operation: null } : url.endsWith("/save") ? { version: 2, process, revision, kind: "saved" } : {}),
      { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    await api.previewAgentSettingsV2("agent-one", { version: 2, process, revision, groups: ["webhook-endpoints"], intent: { kind: "undo" } });
    await api.previewRestoreSettingsV2("agent-one", "operation-one");
    await api.restoreAndRestartSettings("agent-one", "operation-one", "b".repeat(64), 2);
    await api.agentSettingsV2("agent-one", "webhook-endpoints").catch(() => undefined);
    await api.saveAgentSettingsV2("agent-one", { version: 2, process, receipt: "c".repeat(64), confirmed: true }).catch(() => undefined);
    const sent = fetchMock.mock.calls.map(([url, init]) => [String(url).split("/").slice(-1)[0], headerOf(init)]);
    expect(sent).toEqual([["preview", "1"], ["restore-preview", "1"], ["restore", "1"], ["webhook-endpoints", "1"], ["save", null]]);
    for (const index of [1, 2]) expect(JSON.parse(String(fetchMock.mock.calls[index]![1]?.body)).groups).toContain("webhook-endpoints");
  });
});

describe("All-model subagent role negotiation", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const process = { pid: 4242, startedAt: "2030-01-02T12:00:00.000Z" };
  const revision = "a".repeat(64);
  const headersOf = (init: RequestInit | undefined) => new Headers(init?.headers);

  it("offers all-model roles with Helpers and Antigravity v2 on every v2 read and Preview, Undo included, and never on Save, restore or listing", async () => {
    const blocked = { version: 2, process, revision, intent: "undo", kind: "blocked", changes: [], basicChanges: [], warnings: [], basicIssues: [], effects: [], issues: [{ code: "candidate-invalid" }] };
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => new Response(JSON.stringify(url.endsWith("/preview") ? blocked : url.endsWith("/restore-preview") ? { status: "unavailable", reason: "busy" }
      : url.endsWith("/save") ? { version: 2, process, revision, kind: "saved" } : {}), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    await api.previewAgentSettingsV2("agent-one", { version: 2, process, revision, groups: ["delegation"], intent: { kind: "undo" } });
    await api.agentSettingsV2("agent-one", "delegation").catch(() => undefined);
    await api.saveAgentSettingsV2("agent-one", { version: 2, process, receipt: "c".repeat(64), confirmed: true }).catch(() => undefined);
    await api.previewRestoreSettingsV2("agent-one", "operation-one");
    await api.antigravityModelsV2("agent-one", process).catch(() => undefined);
    const sent = fetchMock.mock.calls.map(([url, init]) => {
      const headers = headersOf(init);
      return [String(url).split("/").slice(-1)[0], headers.get("X-Mono-Agent-Settings-Subagent-All-Models"), headers.get("X-Mono-Agent-Settings-Helpers"), headers.get("X-Mono-Agent-Settings-Antigravity")];
    });
    expect(sent).toEqual([["preview", "1", "1", "2"], ["delegation", "1", "1", "2"], ["save", null, null, null], ["restore-preview", null, "1", null], ["antigravity-models", null, null, "2"]]);
  });
});

describe("Agent-default subagent model negotiation", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const process = { pid: 4242, startedAt: "2030-01-02T12:00:00.000Z" };
  const revision = "a".repeat(64);

  it("asks for the agent's default model beside every existing header on v2 reads and Preview only, never on Save, restore or listing", async () => {
    const blocked = { version: 2, process, revision, intent: "undo", kind: "blocked", changes: [], basicChanges: [], warnings: [], basicIssues: [], effects: [], issues: [{ code: "candidate-invalid" }] };
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => new Response(JSON.stringify(url.endsWith("/preview") ? blocked : url.endsWith("/restore-preview") ? { status: "unavailable", reason: "busy" }
      : url.endsWith("/save") ? { version: 2, process, revision, kind: "saved" } : {}), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    await api.previewAgentSettingsV2("agent-one", { version: 2, process, revision, groups: ["delegation"], intent: { kind: "undo" } });
    await api.agentSettingsV2("agent-one", "delegation").catch(() => undefined);
    await api.saveAgentSettingsV2("agent-one", { version: 2, process, receipt: "c".repeat(64), confirmed: true }).catch(() => undefined);
    await api.previewRestoreSettingsV2("agent-one", "operation-one");
    await api.antigravityModelsV2("agent-one", process).catch(() => undefined);
    const names = ["X-Mono-Agent-Settings-Subagent-Agent-Default", "X-Mono-Agent-Settings-Subagent-All-Models", "X-Mono-Agent-Settings-Helpers", "X-Mono-Agent-Settings-Antigravity"];
    const sent = fetchMock.mock.calls.map(([url, init]) => [String(url).split("/").slice(-1)[0], ...names.map((name) => new Headers(init?.headers).get(name))]);
    expect(sent).toEqual([["preview", "1", "1", "1", "2"], ["delegation", "1", "1", "1", "2"], ["save", null, null, null, null], ["restore-preview", null, null, "1", null], ["antigravity-models", null, null, null, "2"]]);
    // Every header an earlier console sent still goes with the read and Preview.
    for (const index of [0, 1]) {
      const headers = new Headers(fetchMock.mock.calls[index]![1]?.headers);
      for (const name of ["X-Mono-Agent-Web-Origin", "X-Mono-Agent-Settings-Cron", "X-Mono-Agent-Settings-Webhook-Endpoints", "X-Mono-Agent-Settings-Trigger-Folders", "X-Mono-Agent-Settings-Telegram-Watchdog"]) expect(headers.get(name)).not.toBeNull();
    }
  });
});
