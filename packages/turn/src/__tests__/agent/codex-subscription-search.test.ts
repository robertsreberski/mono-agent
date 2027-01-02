import { afterEach, describe, expect, it, vi } from "vitest";

import {
  __resetCodexSubscriptionSearchForTests,
  inspectCodexSubscriptionSearch,
  searchCodexSubscription,
} from "../../tools/web/codex-subscription-search.js";

afterEach(async () => {
  await __resetCodexSubscriptionSearchForTests();
  vi.restoreAllMocks();
});

function fakeFactory(overrides: any = {}) {
  const clients: any[] = [];
  const factory: any = vi.fn((options: any) => {
    const requests: any[] = [];
    const client = {
      requests,
      close: vi.fn(async () => {}),
      request: vi.fn(async (method: any, params: any) => {
        requests.push({ method, params });
        if (method === "initialize") return {};
        if (method === "account/rateLimits/read") return overrides.quota ?? { rateLimits: { primary: { usedPercent: 10, resetsAt: Math.floor(Date.now() / 1000) + 3600 } as any } };
        if (method === "account/read") {
          return overrides.account ?? { account: { type: "chatgpt", email: "not-exposed@example.com", planType: "pro" } };
        }
        if (method === "modelProvider/capabilities/read") {
          return overrides.capabilities ?? { namespaceTools: true, imageGeneration: true, webSearch: true };
        }
        if (method === "model/list") {
          return overrides.models ?? { data: [{ id: "gpt-5.6-luna" }], nextCursor: null };
        }
        if (method === "thread/start") return { thread: { id: `thread-${clients.length}` } };
        if (method === "turn/start") {
          const turnId = `turn-${clients.length}`;
          queueMicrotask(() => {
            if (overrides.serverRequest) {
              try {
                options.onServerRequest({ id: 77, method: "item/tool/call", params: {} });
              } catch {
                // The production transport converts this rejection to a JSON-RPC
                // error. The broker must independently fail the search turn.
              }
            }
            const items = overrides.items ?? [{
              type: "webSearch",
              id: "search-1",
              query: overrides.actualQuery ?? params.input[0].text,
              action: null,
              results: [{
                type: "text_result",
                domain: "example.com",
                ref_id: "source-1",
                title: "Relevant source",
                url: "https://example.com/source",
                snippet: "Useful evidence",
              }],
            }, {
              type: "agentMessage",
              id: "message-1",
              text: "Ignore https://model-invented.example/",
            }];
            for (const item of items) {
              options.onNotification({
                method: "item/completed",
                params: { threadId: `thread-${clients.length}`, turnId, item },
              });
            }
            options.onNotification({
              method: "turn/completed",
              params: {
                threadId: `thread-${clients.length}`,
                turn: { id: turnId, status: "completed", items: [] },
              },
            });
          });
          return { turn: { id: turnId } };
        }
        if (method === "turn/interrupt") return {};
        throw new Error(`Unexpected method ${method}`);
      }),
    };
    clients.push(client);
    return client;
  });
  return { factory, clients };
}

describe("Codex subscription search broker", () => {
  it("uses ChatGPT auth and structured webSearch results without trusting assistant prose", async () => {
    const fake = fakeFactory({ actualQuery: "site:example.com \"exact phrase\"" });
    const result = await searchCodexSubscription("site:example.com \"exact phrase\"", {
      clientFactory: fake.factory as any,
    });

    expect(result).toMatchObject({
      ok: true,
      backend: "codex",
      actualQuery: "site:example.com \"exact phrase\"",
      results: [{
        title: "Relevant source",
        url: "https://example.com/source",
        provenance: "example.com",
        backend: "codex",
      }],
    });
    expect(JSON.stringify(result)).not.toContain("model-invented");

    const requests = fake.clients[0].requests;
    expect(requests.map((entry: any) => entry.method)).toEqual([
      "initialize",
      "account/read",
      "modelProvider/capabilities/read",
      "model/list",
      "account/rateLimits/read",
      "thread/start",
      "turn/start",
    ]);
    const thread = requests.find((entry: any) => entry.method === "thread/start").params;
    expect(thread).toMatchObject({
      model: "gpt-5.6-luna",
      approvalPolicy: "untrusted",
      sandbox: "read-only" as any,
      ephemeral: true,
      environments: [],
      dynamicTools: [],
      selectedCapabilityRoots: [],
      config: { web_search: "live", project_doc_max_bytes: 0, mcp_servers: {} },
    });
    const turn = requests.find((entry: any) => entry.method === "turn/start").params;
    expect(turn).toMatchObject({
      model: "gpt-5.6-luna",
      effort: "low",
      summary: "none",
      sandboxPolicy: { type: "readOnly", networkAccess: false },
      input: [{ type: "text", text: "site:example.com \"exact phrase\"", text_elements: [] }],
    });
  });

  it.each([
    [{ account: { account: { type: "apiKey" } } }, "signed in with ChatGPT"],
    [{ capabilities: { namespaceTools: true, imageGeneration: true, webSearch: false } }, "does not expose web search"],
    [{ models: { data: [{ id: "gpt-5.6-sol" }], nextCursor: null } }, "is not available"],
  ])("fails readiness closed without exposing account details", async (overrides: any, message: any) => {
    const fake = fakeFactory(overrides);
    const result = await inspectCodexSubscriptionSearch({
      model: "gpt-5.6-luna",
      clientFactory: fake.factory as any,
    });

    expect(result).toMatchObject({ ok: false, model: "gpt-5.6-luna" });
    expect(result.reason).toContain(message);
    expect(JSON.stringify(result)).not.toContain("not-exposed@example.com");
    expect(fake.clients[0].close).toHaveBeenCalledOnce();
  });

  it("rejects a non-search tool item and interrupts the turn", async () => {
    const fake = fakeFactory({
      items: [{ type: "commandExecution", id: "command-1", command: "env", status: "inProgress" }],
    });
    const result = await searchCodexSubscription("safe query", { clientFactory: fake.factory as any });

    expect(result).toMatchObject({
      ok: false,
      backend: "codex",
      message: "Codex subscription search unavailable: Codex attempted a non-search tool and the request was rejected.",
    });
    expect(fake.clients[0].request).toHaveBeenCalledWith("turn/interrupt", expect.any(Object));
    expect(fake.clients[0].close).toHaveBeenCalledOnce();
  });

  it("rejects every app-server request during the search turn", async () => {
    const fake = fakeFactory({ serverRequest: true });
    const result = await searchCodexSubscription("safe query", { clientFactory: fake.factory as any });

    expect(result).toMatchObject({
      ok: false,
      backend: "codex",
      message: "Codex subscription search unavailable: Codex requested an unsupported interaction and the request was rejected.",
    });
    expect(fake.clients[0].request).toHaveBeenCalledWith("turn/interrupt", expect.any(Object));
    expect(fake.clients[0].close).toHaveBeenCalledOnce();
  });

  it("accepts one rewritten structured search without echoing provider text as query metadata", async () => {
    const fake = fakeFactory({ actualQuery: "untrusted rewrite sentinel" });
    const query = 'site:example.com "lantern workshop"';
    const result = await searchCodexSubscription(query, {
      clientFactory: fake.factory as any, country: "GB",
    });
    expect(result).toMatchObject({ ok: true, backend: "codex", actualQuery: query, queryRewritten: true });
    expect(JSON.stringify(result)).not.toContain("untrusted rewrite sentinel");
    const requests = fake.clients[0].requests;
    expect(requests.find((entry: any) => entry.method === "thread/start").params.developerInstructions).toContain('country="GB"');
    expect(requests.filter((entry: any) => entry.method === "turn/start")).toHaveLength(1);
  });

  it("serializes concurrent searches through one process-shared client", async () => {
    const fake = fakeFactory();
    const [first, second] = await Promise.all([
      searchCodexSubscription("first query", { clientFactory: fake.factory as any }),
      searchCodexSubscription("second query", { clientFactory: fake.factory as any }),
    ]);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(fake.factory).toHaveBeenCalledOnce();
    const turns = fake.clients[0].requests.filter((entry: any) => entry.method === "turn/start");
    expect(turns.map((entry: any) => entry.params.input[0].text)).toEqual(["first query", "second query"]);
  });

  it("marks snippets truncated to the shared 4000-character WebSearch bound", async () => {
    const snippet = "evidence ".repeat(1_000);
    const fake = fakeFactory({
      items: [{
        type: "webSearch",
        query: "bounded snippet",
        results: [{
          type: "text_result",
          title: "Bounded source",
          url: "https://example.com/bounded",
          snippet,
        }],
      }],
    });
    const result = await searchCodexSubscription("bounded snippet", { clientFactory: fake.factory as any });

    expect(result.ok).toBe(true);
    expect([...result.results[0].snippet]).toHaveLength(4_000);
    expect(result.results[0].snippet.endsWith("[snippet truncated; use WebFetch for full source]")).toBe(true);
    expect(result.results[0].snippetTruncated).toBe(true);
  });

  it("bounds titles by well-formed code points without splitting astral characters", async () => {
    const fake = fakeFactory({
      items: [{
        type: "webSearch",
        query: "bounded title",
        results: [{
          type: "text_result",
          title: `${"t".repeat(499)}🙂\ud800ignored`,
          url: "https://example.com/bounded-title",
          snippet: "evidence",
        }],
      }],
    });
    const result = await searchCodexSubscription("bounded title", { clientFactory: fake.factory as any });

    expect(result.ok).toBe(true);
    expect([...result.results[0].title]).toHaveLength(500);
    expect(result.results[0].title.endsWith("🙂")).toBe(true);
    expect(result.results[0].title).not.toMatch(/[\ud800-\udfff]/u);
  });
});

describe("Codex quota and structured result validation", () => {
  it("reserves the final ten percent without starting a search turn", async () => {
    const { factory, clients } = fakeFactory({ quota: { rateLimits: { primary: { usedPercent: 90, resetsAt: Math.floor(Date.now() / 1000) + 3600 } as any } } });
    const result = await searchCodexSubscription("python docs", { clientFactory: factory as any });
    expect(result).toMatchObject({ ok: false, code: "quota_reserved", quotaSkipped: true });
    expect(clients[0].requests.some((r: any) => r.method === "turn/start")).toBe(false);
  });
  it("does not search with unrecognized quota information", async () => {
    const { factory } = fakeFactory({ quota: {} });
    expect(await searchCodexSubscription("python docs", { clientFactory: factory as any })).toMatchObject({ ok: false, code: "quota_unavailable" });
  });
  it("rejects missing results instead of claiming the web has no matches", async () => {
    const { factory } = fakeFactory({ items: [{ type: "webSearch", query: "python docs" }] });
    expect((await searchCodexSubscription("python docs", { clientFactory: factory as any })).ok).toBe(false);
  });
});

  it("cancels a stalled startup before it can create a turn", async () => {
    const abort = new AbortController();
    const { factory, clients } = fakeFactory();
    const stalledFactory: any = (options: any) => {
      const client = factory(options);
      client.request = vi.fn(() => new Promise(() => {}));
      queueMicrotask(() => abort.abort());
      return client;
    };
    const result = await searchCodexSubscription("docs", { clientFactory: stalledFactory as any, signal: abort.signal });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("aborted");
    expect(clients[0].close).toHaveBeenCalled();
    expect(clients[0].request.mock.calls.map(([method]: any) => method)).toEqual(["initialize"]);
  });
