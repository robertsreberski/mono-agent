import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";

import { ollamaProvider } from "../../tools/web/search-providers/ollama.js";
import {
  __resetWebSearchThrottleForTests,
  performWebSearch,
} from "../../tools/web/web-search.js";
import { createWebSearchRunState } from "../../tools/web/web-search-state.js";
import { __resetSharedSearchCacheForTests } from "../../tools/web/web-controller.js";
import { passthroughSandbox } from "../../agent/sandbox-seam.js";
import { mkdtempSync } from "node:fs";
import { resolve } from "node:path";

const ENV_NAME = "MONO_AGENT_TEST_OLLAMA_WEB_KEY";

function runtimeContext(workspace: any, sandbox: any = passthroughSandbox): any {
  return { workspace, sandbox };
}

beforeEach(() => {
  __resetWebSearchThrottleForTests({ minSpacingMs: 0 });
  __resetSharedSearchCacheForTests();
});

afterEach(() => {
  delete process.env[ENV_NAME];
});

describe("hosted Ollama apiKeyEnv resolution", () => {
  it("configures from apiKeyEnv alone", () => {
    const configured: any = ollamaProvider.configure(
      { ollama: { baseUrl: "https://ollama.com", apiKeyEnv: ENV_NAME } },
      "ollama",
    );
    // Without the fix this is { error: "Hosted Ollama Web Search requires a
    // resolved API key.", code: "auth_missing" } because the loader only
    // carries the variable name.
    expect(configured).not.toHaveProperty("error");
    expect(configured.value!.ollama).toMatchObject({
      baseUrl: "https://ollama.com",
      apiKeyEnv: ENV_NAME,
    });
  });

  it("sends the resolved bearer token at use", async () => {
    process.env[ENV_NAME] = "env-resolved-key";
    const seen: Record<string, any> = {};
    const fetchImpl: any = vi.fn(async (url: any, init: any) => {
      seen.authorization = init?.headers?.Authorization;
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    });
    const dir = mkdtempSync(resolve("/tmp", "agent-runtime-ollama-"));
    const result = await performWebSearch({ query: "hello" }, {
      searchConfig: {
        backend: "ollama",
        ollama: { baseUrl: "https://ollama.com", apiKeyEnv: ENV_NAME },
      },
      searchState: createWebSearchRunState({}),
      fetchImpl,
      ctx: runtimeContext(dir) as unknown as import("../../tools/shared/tool-context.js").ToolContext,
    });
    expect(result).toMatchObject({ error: false });
    expect(seen.authorization).toBe("Bearer env-resolved-key");
  });

  it("prefers the declared name over a stale inline literal", async () => {    // Declared-name-authoritative: an unset name yields nothing even when an
    // inline literal is present, so a stale literal can never authenticate as
    // a newly selected credential the way the base loader's semantics required.
    delete process.env[ENV_NAME];
    const dir = mkdtempSync(resolve("/tmp", "agent-runtime-ollama-"));
    const result = await performWebSearch({ query: "hello" }, {
      searchConfig: {
        backend: "ollama",
        ollama: { baseUrl: "https://ollama.com", apiKeyEnv: ENV_NAME, apiKey: "stale-literal" },
      },
      searchState: createWebSearchRunState({}),
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ results: [] }))),
      ctx: runtimeContext(dir) as unknown as import("../../tools/shared/tool-context.js").ToolContext,
    });
    expect(result).toMatchObject({ error: true });
    expect(JSON.stringify(result)).toContain("auth_missing");
  });

  it("returns auth_missing at use when the named variable is unset", async () => {
    delete process.env[ENV_NAME];
    const dir = mkdtempSync(resolve("/tmp", "agent-runtime-ollama-"));
    const result = await performWebSearch({ query: "hello" }, {
      searchConfig: {
        backend: "ollama",
        ollama: { baseUrl: "https://ollama.com", apiKeyEnv: ENV_NAME },
      },
      searchState: createWebSearchRunState({}),
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ results: [] }))),
      ctx: runtimeContext(dir) as unknown as import("../../tools/shared/tool-context.js").ToolContext,
    });
    expect(result).toMatchObject({ error: true });
    expect(JSON.stringify(result)).toContain("auth_missing");
  });

  it.each([
    { backend: ["ollama", "searxng"], attempts: ["ollama", "searxng"], failures: [{ backend: "ollama", code: "unavailable", requests: 0 }] },
    { backend: ["searxng"], attempts: ["searxng"], failures: [] },
    { backend: "searxng", attempts: ["searxng"], failures: [] },
  ])("preparing hosted Ollama without a key does not stop $backend", async ({ backend, attempts, failures }) => {
    const fetchImpl = vi.fn(async (_url: unknown, _options: unknown) => Response.json({ results: [{ url: "https://example.com/atlas", title: "Atlas search", content: "Atlas search reference" }] }));
    const result = await performWebSearch({ query: "Atlas search" }, {
      searchConfig: { backend, searxng: { endpoint: "http://127.0.0.1:8088" }, ollama: { baseUrl: "https://ollama.com" } },
      searchState: createWebSearchRunState({}), fetchImpl, ctx: runtimeContext("/fictional/atlas"),
    });
    expect(result).toMatchObject({ error: false, outcome: { attemptedBackends: attempts, backend: "searxng", dispatchesUsed: 1 } });
    expect(result.outcome.providerAttempts ?? []).toEqual(failures.map((item) => expect.objectContaining(item)));
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledWith(expect.stringMatching(/^http:\/\/127\.0\.0\.1:8088\//u), expect.anything());
  });

  it("does not dispatch strict hosted Ollama before a key is bound", async () => {
    const fetchImpl = vi.fn();
    const result = await performWebSearch({ query: "Atlas search" }, {
      searchConfig: { backend: "ollama", ollama: { baseUrl: "https://ollama.com" } },
      searchState: createWebSearchRunState({}), fetchImpl, ctx: runtimeContext("/fictional/atlas"),
    });
    expect(result).toMatchObject({ error: true, outcome: { code: "auth_missing", dispatchesUsed: 0 } });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("keys the shared search cache by credential digest, never the value", async () => {
    // A rotation must change the identity (otherwise operators sharing a
    // process read each other's cached results); the value itself must never
    // appear in it.
    const { ollamaCacheIdentity } = await import("../../tools/web/web-controller.js");
    const config: any = { baseUrl: "https://ollama.com", apiKeyEnv: ENV_NAME };
    process.env[ENV_NAME] = "key-one";
    const first = ollamaCacheIdentity(config);
    expect(JSON.stringify(first)).not.toContain("key-one");
    expect(first).toMatchObject({ apiKeyEnv: ENV_NAME });
    expect(typeof first.credentialDigest).toBe("string");
    await searchOnce();
    process.env[ENV_NAME] = "key-two";
    const second = ollamaCacheIdentity(config);
    expect(second.credentialDigest).not.toBe(first.credentialDigest);
    expect(JSON.stringify(second)).not.toContain("key-two");

    async function searchOnce() {
      const dir = mkdtempSync(resolve("/tmp", "agent-runtime-ollama-"));
      return performWebSearch({ query: "rotation probe" }, {
        searchConfig: { backend: "ollama", ollama: { ...config } },
        searchState: createWebSearchRunState({}),
        fetchImpl: vi.fn(async () =>
          new Response(JSON.stringify({ results: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })),
        ctx: runtimeContext(dir) as unknown as import("../../tools/shared/tool-context.js").ToolContext,
      });
    }
  });
});
