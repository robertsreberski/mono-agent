import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ConversationHarnessRuntimeOptionsInput } from "@mono-agent/conversation";
import { appendGraphBatch, createBujoMemoryStore, dailyFilePath } from "@mono-agent/memory/bujo";
import { MemoryRetrievalService } from "../memory/memory-retrieval.js";
import { afterEach, describe, expect, it } from "vitest";

import {
  createMemoryRememberRuntimeExtension,
  createMemoryRememberServer,
  isRememberCapableStore,
  isRememberToolAllowed,
  MEMORY_REMEMBER_MCP_SERVER_NAME,
  REMEMBER_TOOL_NAME,
  type RememberCapableStore,
} from "../memory/memory-remember.js";

const FIXED = new Date("2026-09-03T10:00:00.000Z");
const stores: { close(): Promise<void> }[] = [];

afterEach(async () => {
  while (stores.length > 0) await stores.pop()!.close().catch(() => undefined);
});

function writableStore() {
  const dir = mkdtempSync(join(tmpdir(), "agent-app-remember-"));
  const store = createBujoMemoryStore({ root: dir, clock: () => FIXED });
  stores.push(store);
  return { dir, store: store as unknown as RememberCapableStore };
}

function dailyContent(dir: string): string {
  try {
    return readFileSync(dailyFilePath(dir, FIXED), "utf8");
  } catch {
    return "";
  }
}

async function callRemember(
  store: RememberCapableStore,
  text: string,
  env: Record<string, string | undefined> = {},
  details: { about?: string; supersedes?: string; replaceable?: boolean } = {},
) {
  const server = createMemoryRememberServer(store, "conv-1", env);
  const client = new Client({ name: "remember-test", version: "1.0.0" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const listed = await client.listTools();
    const result = await client.callTool({ name: REMEMBER_TOOL_NAME, arguments: { text, ...details } });
    return { listed, result: result as { isError?: boolean; structuredContent?: Record<string, unknown>;
      content?: Array<{ type: string; text?: string }> } };
  } finally {
    await client.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  }
}

function request(): ConversationHarnessRuntimeOptionsInput {
  return {
    request: {
      conversationId: "web:thread-one",
      userMessage: "Remember something",
      abortSignal: new AbortController().signal,
    },
    runId: "run-one",
    context: {} as never,
  };
}

describe("isRememberToolAllowed", () => {
  it.each([
    REMEMBER_TOOL_NAME,
    `mcp__${MEMORY_REMEMBER_MCP_SERVER_NAME}__${REMEMBER_TOOL_NAME}`,
    `mcp__${MEMORY_REMEMBER_MCP_SERVER_NAME}__*`,
    "*",
  ])("accepts the supported policy spelling %s", (name) => {
    expect(isRememberToolAllowed({ allowedTools: [name], disallowedTools: [] })).toBe(true);
  });

  it("keeps deny and restrictive policies authoritative", () => {
    expect(isRememberToolAllowed({
      allowedTools: ["*"],
      disallowedTools: [REMEMBER_TOOL_NAME],
    })).toBe(false);
    expect(isRememberToolAllowed({ allowedTools: ["*"], disallowedTools: ["*"] })).toBe(false);
    expect(isRememberToolAllowed({ allowedTools: ["Read"], disallowedTools: [] })).toBe(false);
    expect(isRememberToolAllowed(undefined)).toBe(false);
  });
});

describe("isRememberCapableStore", () => {
  it("requires an affirmative capability, not just a remember method", () => {
    // A read-only store structurally HAS remember(); only the signal separates them.
    expect(isRememberCapableStore({ remember: async () => ({}), supportsRemember: () => false })).toBe(false);
    // A generic read-only MemoryStore has no durable write surface at all.
    expect(isRememberCapableStore({ persistCompletedTurn: async () => ({}) })).toBe(false);
    expect(isRememberCapableStore(undefined)).toBe(false);
    expect(isRememberCapableStore({ remember: async () => ({}), supportsRemember: () => true })).toBe(true);
  });
});

describe("Remember tool", () => {
  it("supersedes through the real BuJo store, MCP tool and shared recall cache", async () => {
    const dir = mkdtempSync(join(tmpdir(), "remember-e2e-fictional-"));
    appendGraphBatch(dir, { entities: [{ id: "person:morgan", name: "Morgan", type: "person",
      createdAt: FIXED.toISOString() }], associations: [] });
    const store = createBujoMemoryStore({ root: dir, clock: () => FIXED, dim: 8,
      embeddings: { id: "fictional-8", embed: async (texts) => texts.map(() => Array(8).fill(1 / Math.sqrt(8))) },
      tier: "bujo", llm: { id: "unused", complete: async () => "[]" } });
    stores.push(store);
    const service = new MemoryRetrievalService(store, {});
    const first = await callRemember(service, "Morgan's dated note recorded an open question.", {}, { about: "person:morgan" });
    const priorId = first.result.structuredContent?.id as string;
    await service.load("conv-1", "Morgan's dated question", { turnId: "turn-1" });
    await service.recallForTurn("turn-1", "Morgan's dated question");
    const next = await callRemember(service, "Morgan's dated note resolved the question.", {},
      { about: "person:morgan", supersedes: priorId });
    const nextId = next.result.structuredContent?.id;
    expect(next.result.structuredContent).toMatchObject({ supersededId: priorId, duplicate: false });
    expect(next.result.content?.[0]?.text).toContain(`replaced ${priorId}`);
    const hits = await service.recallForTurn("turn-1", "Morgan's dated question");
    expect(hits.map((hit) => hit.record.id)).toContain(nextId);
    expect(hits.map((hit) => hit.record.id)).not.toContain(priorId);

    const unlinked = await callRemember(service, "A dated scan observed the Maple project was pending.", {},
      { replaceable: true });
    const unlinkedId = unlinked.result.structuredContent?.id as string;
    const updated = await callRemember(service, "A dated scan observed the Maple project was completed.", {},
      { supersedes: unlinkedId });
    expect(updated.result.structuredContent).toMatchObject({ duplicate: false, supersededId: unlinkedId });
    const ownerFact = await callRemember(service, "Morgan's durable preference is short summaries.");
    const ownerFactId = ownerFact.result.structuredContent?.id as string;
    const refused = await callRemember(service, "Morgan now prefers long summaries according to a scan.", {},
      { supersedes: ownerFactId });
    expect(refused.result.isError).toBe(true);
    expect(refused.result.structuredContent).toMatchObject({ stored: false });
  });
  it("retains the original text-only schema and description for unsupported stores", async () => {
    const { store } = writableStore();
    const { listed, result } = await callRemember(store, "Morgan wrote a dated note.");
    expect(listed.tools[0]?.inputSchema.properties).toHaveProperty("text");
    expect(JSON.stringify(listed.tools[0]?.inputSchema)).toBe(JSON.stringify({
      type: "object", properties: { text: { type: "string", minLength: 1,
        description: "One self-contained fact to store, at most 500 characters. Stored as a single line: surrounding and internal whitespace is normalized, so write it as one sentence." } },
      required: ["text"], $schema: "http://json-schema.org/draft-07/schema#",
    }));
    expect(listed.tools[0]?.description).toBe("Durably save one specific fact to long-term memory so it survives this conversation. "
      + "Use it when the user asks you to remember something, or states a lasting preference, decision, or "
      + "fact worth keeping; use MemoryRecall to read memory back. Write one self-contained sentence that "
      + "still makes sense months from now, with no pronouns or references that depend on the current "
      + "conversation; it is stored as a single normalized line. Do not use it for transient task state, for "
      + "anything the user asked you to forget, or for credentials, tokens, or other secrets — secret-shaped "
      + "text is rejected. Memory is append-only: you cannot edit or delete what you store.");
    expect(result.isError).not.toBe(true);
  });

  it("rejects unsolicited detail arguments on a text-only store without changing its schema", async () => {
    const { dir, store } = writableStore();
    for (const details of [{ about: "person:morgan" }, { supersedes: "C-example" }, { replaceable: true }]) {
      const { listed, result } = await callRemember(store, "Morgan recorded a dated note.", {}, details);
      expect(Object.keys(listed.tools[0]?.inputSchema.properties ?? {})).toEqual(["text"]);
      expect(result.isError).toBe(true);
      expect(result.content?.[0]?.text).toContain("Input validation error");
    }
    expect(dailyContent(dir)).toBe("");
  });

  it("returns the replacement ID without permitting caller-provided attribution", async () => {
    const writes: unknown[] = [];
    const store: RememberCapableStore = {
      supportsRemember: () => true,
      supportsRememberDetails: () => true,
      remember: async () => { throw new Error("wrong path"); },
      rememberDetails: async (_conversation, text, details) => {
        writes.push({ text, details });
        return { id: "replacement", source: "daily/example.md", text, duplicate: false,
          supersededId: "original" };
      },
    };
    const response = await callRemember(store, "Morgan noted the update.", {}, {
      about: "person:morgan", supersedes: "original",
    });
    expect(Object.keys(response.listed.tools[0]?.inputSchema.properties ?? {})).toEqual(["text", "about", "supersedes", "replaceable"]);
    expect(response.listed.tools[0]?.description).toContain("Explicit supersedes replaces");
    expect(response.result.structuredContent).toMatchObject({ id: "replacement", supersededId: "original" });
    expect(response.result.content?.[0]?.text).toContain("(replaced original)");
    expect(writes).toEqual([expect.objectContaining({ text: "Morgan noted the update.",
      details: expect.objectContaining({ about: "person:morgan", supersedes: "original" }),
    })]);
  });
  it("stores one normalized fact and reports what was actually written", async () => {
    const { dir, store } = writableStore();
    const { listed, result } = await callRemember(store, "  Robert   deploys\non Fridays.  ");

    expect(listed.tools.map((tool) => tool.name)).toEqual([REMEMBER_TOOL_NAME]);
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      schema: 1,
      storedText: "Robert deploys on Fridays.",
      duplicate: false,
      source: "daily/2026-09-03.md",
    });
    expect(dailyContent(dir)).toContain("Robert deploys on Fridays.");
  });

  it("reports an already-stored fact as a duplicate without appending again", async () => {
    const { dir, store } = writableStore();
    await callRemember(store, "Robert prefers squash merges.");
    const before = dailyContent(dir);
    const { result } = await callRemember(store, "Robert prefers squash merges.");

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ duplicate: true });
    expect(dailyContent(dir)).toBe(before);
  });

  it("surfaces a failed durable write as an error rather than a silent success", async () => {
    const failing: RememberCapableStore = {
      supportsRemember: () => true,
      remember: async () => { throw new Error("disk is full"); },
    };
    const { result } = await callRemember(failing, "A fact that cannot land.");
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ stored: false });
  });

  it("rejects text that is too long once normalized, without writing", async () => {
    const { dir, store } = writableStore();
    const { result } = await callRemember(store, "x".repeat(501));
    expect(result.isError).toBe(true);
    expect(dailyContent(dir)).toBe("");
  });
});

describe("Remember tool — credential rejection", () => {
  it.each([
    ["an OpenAI-shaped key", `sk-${"a".repeat(48)}`],
    ["a GitHub-shaped token", `ghp_${"b".repeat(36)}`],
    ["a Slack-shaped token", `xoxb-${"1".repeat(24)}`],
    ["a bearer header", "Authorization: Bearer abcdefghijklmnopqrstuvwxyz"],
    ["a Telegram-shaped bot token", `123456789:${"C".repeat(30)}`],
  ])("refuses to persist %s", async (_label, secret) => {
    const { dir, store } = writableStore();
    const { result } = await callRemember(store, `The deploy key is ${secret}`);

    expect(result.isError).toBe(true);
    // The point is non-persistence, not merely an error result.
    expect(dailyContent(dir)).toBe("");
    expect(await (store as never as { recall(q: string): Promise<unknown[]> }).recall(secret)).toHaveLength(0);
  });

  it("refuses to persist a configured credential value this agent actually holds", async () => {
    const { dir, store } = writableStore();
    const { result } = await callRemember(
      store,
      "The staging password is caller-only-secret-value.",
      { TEST_API_KEY: "caller-only-secret-value" },
    );

    expect(result.isError).toBe(true);
    expect(dailyContent(dir)).toBe("");
  });

  it("refuses a payload that only becomes secret-shaped after NFKC normalization", async () => {
    // Fullwidth Latin letters are not `sk-` to a raw regex, but NFKC folds them
    // into ASCII. Checking the raw argument instead of the normalized stored
    // text would let this through and then persist a real credential.
    const { dir, store } = writableStore();
    const fullwidth = `ｓｋ－${"a".repeat(48)}`;
    expect(fullwidth.normalize("NFKC").startsWith("sk-")).toBe(true);

    const { result } = await callRemember(store, `The key is ${fullwidth}`);
    expect(result.isError).toBe(true);
    expect(dailyContent(dir)).toBe("");
  });

  it("refuses a configured secret written with compatibility characters", async () => {
    const { dir, store } = writableStore();
    // Fullwidth Latin/digits normalize into the configured token's ASCII form.
    const { result } = await callRemember(
      store,
      "The bot token is ｚｔ９ｑ４ｗ７ｘ.",
      { SLACK_TOKEN: "zt9q4w7x" },
    );

    expect(result.isError).toBe(true);
    expect(dailyContent(dir)).toBe("");
  });

  it("measures configured-secret length in the normalized storage domain", async () => {
    const { dir, store } = writableStore();
    // The two-code-unit configured value expands to four stored characters.
    // Filtering on raw length would omit it before the NFKC-aware comparison.
    const compatibilitySecret = "ﬃx";
    expect(compatibilitySecret).toHaveLength(2);
    expect(compatibilitySecret.normalize("NFKC")).toBe("ffix");

    const { result } = await callRemember(
      store,
      "The compact credential is ffix.",
      { TEST_API_KEY: compatibilitySecret },
    );

    expect(result.isError).toBe(true);
    expect(dailyContent(dir)).toBe("");
  });

  it("does not treat a credential NAME reference as a credential value", async () => {
    // `*_ENV` holds the name of a variable, never a secret, mirroring the
    // env/path carve-out that secretBearingPointer already applies.
    //
    // Deliberately narrow: `*_TOKENS` is NOT excluded any more, so a
    // credential-named budget such as ..._KEEP_RECENT_TOKENS=8000 does make the
    // literal 8000 unstorable. That false rejection is the accepted cost of not
    // weakening a guard shared by other persistence boundaries.
    const { dir, store } = writableStore();
    const { result } = await callRemember(
      store,
      "The embeddings key is read from OPENAI_API_KEY at startup.",
      { MONO_AGENT_MEMORY_EMBEDDINGS_API_KEY_ENV: "OPENAI_API_KEY" },
    );

    expect(result.isError).not.toBe(true);
    expect(dailyContent(dir)).toContain("read from OPENAI_API_KEY");
  });

  it("still rejects a short or numeric configured credential", async () => {
    // Raising the length floor or skipping numeric values to quiet false
    // positives would also widen every persistence guard using this helper.
    const { dir, store } = writableStore();
    const { result } = await callRemember(
      store,
      "The vault PIN is 90210 by the way.",
      { VAULT_PASSWORD: "90210" },
    );

    expect(result.isError).toBe(true);
    expect(dailyContent(dir)).toBe("");
  });
});

describe("Remember tool — widened credential coverage", () => {
  it.each([
    ["a Slack app-level token", `xapp-${"a".repeat(24)}`],
    ["a GitHub fine-grained PAT", `github_pat_${"b".repeat(24)}`],
    ["an AWS access key id", `AKIA${"C".repeat(16)}`],
    ["a lowercase bearer credential", `bearer ${"d".repeat(24)}`],
  ])("refuses to persist %s", async (_label, secret) => {
    const { dir, store } = writableStore();
    const { result } = await callRemember(store, `The value is ${secret}`);
    expect(result.isError).toBe(true);
    expect(dailyContent(dir)).toBe("");
  });

  it("still scans a credential-named variable whose name ends in _TOKENS", async () => {
    // A blanket `*_TOKENS` carve-out dropped real credential holders such as
    // SERVICE_API_TOKENS, and this helper backs other persistence guards.
    const { dir, store } = writableStore();
    const { result } = await callRemember(
      store,
      "The service value is opaque-live-token-1 for now.",
      { SERVICE_API_TOKENS: "opaque-live-token-1" },
    );
    expect(result.isError).toBe(true);
    expect(dailyContent(dir)).toBe("");
  });

  it("stores an ordinary fact naming a run artifact", async () => {
    // The shared visible-text guard flags run-artifact filenames as private
    // evidence, which says nothing about credentials in a memory fact.
    const { dir, store } = writableStore();
    const { result } = await callRemember(store, "The release script writes build.summary.json at the end.");
    expect(result.isError).not.toBe(true);
    expect(dailyContent(dir)).toContain("build.summary.json");
  });

  it("reports a durable enhanced intent as partial and asks for exact details on retry", async () => {
    const store: RememberCapableStore = {
      supportsRemember: () => true, supportsRememberDetails: () => true,
      remember: async () => { throw new Error("wrong path"); },
      rememberDetails: async () => {
        throw Object.assign(new Error("fictional replay interruption"), { rememberIntentWritten: true });
      },
    };
    const { result } = await callRemember(store, "Morgan recorded a dated update.", {}, {
      about: "person:morgan", supersedes: "original",
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ stored: true, indexed: false });
  });

  it("reports a partial write as durable-but-unindexed instead of not stored", async () => {
    // Saying "not stored" after the canonical append already landed would invite
    // the model to reword and create a second memory for one fact.
    const partial: RememberCapableStore = {
      supportsRemember: () => true,
      remember: async () => {
        const error = new Error("index projection failed") as Error & { canonicalWritten?: boolean };
        error.canonicalWritten = true;
        throw error;
      },
    };
    const { result } = await callRemember(partial, "A fact whose index failed.");
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ stored: true, indexed: false });
  });
});

describe("Remember tool — credential-shape precision", () => {
  it("refuses an AWS temporary (STS) access key id", async () => {
    const { dir, store } = writableStore();
    const { result } = await callRemember(store, `The id is ASIA${"C".repeat(16)}`);
    expect(result.isError).toBe(true);
    expect(dailyContent(dir)).toBe("");
  });

  it.each([
    ["one-character username and password", Buffer.from("a:b").toString("base64")],
    ["Unicode username and password", Buffer.from("ü:päss").toString("base64")],
    ["a legacy single-byte username", Buffer.from([0xfc, 0x3a, 0x70, 0x61, 0x73, 0x73]).toString("base64")],
  ])("refuses an HTTP Basic credential with %s", async (_label, encoded) => {
    // A length floor cannot separate Basic credentials from prose, and valid
    // RFC 7617 credentials are byte sequences, not necessarily UTF-8.
    const { dir, store } = writableStore();
    const { result } = await callRemember(store, `The header is Basic ${encoded}`);
    expect(result.isError).toBe(true);
    expect(dailyContent(dir)).toBe("");
  });

  it.each([
    ["Basic authentication", "We use Basic authentication for that endpoint."],
    ["Bearer authentication", "Bearer authentication is required there."],
  ])("stores prose that merely names the %s scheme", async (_label, text) => {
    // `\S{12,}` treated the word "authentication" as a credential payload.
    const { dir, store } = writableStore();
    const { result } = await callRemember(store, text);
    expect(result.isError).not.toBe(true);
    expect(dailyContent(dir)).toContain("authentication");
  });
});

describe("Remember runtime extension — production wiring", () => {
  it("uses the environment supplied by the host, not process.env", async () => {
    // The host resolves `options.env` as authoritative and persistence honours
    // it. Composing Remember without it silently fell back to process.env, so a
    // credential supplied only through the host was invisible to the guard.
    const { dir, store } = writableStore();
    const extension = await createMemoryRememberRuntimeExtension(store, {
      env: { HOST_ONLY_API_KEY: "host-only-secret-value" },
    })(request());
    try {
      const url = (extension.runtimeOptions?.mcpServers as Record<string, { url?: string }>)
        ?.[MEMORY_REMEMBER_MCP_SERVER_NAME]?.url;
      if (typeof url !== "string") throw new Error("Remember endpoint was not registered.");
      const client = new Client({ name: "remember-env-test", version: "1.0.0" }, { capabilities: {} });
      await client.connect(new StreamableHTTPClientTransport(new URL(url)) as never);
      try {
        const result = await client.callTool({
          name: REMEMBER_TOOL_NAME,
          arguments: { text: "The staging value is host-only-secret-value." },
        }) as { isError?: boolean };
        expect(result.isError).toBe(true);
        expect(dailyContent(dir)).toBe("");
      } finally {
        await client.close().catch(() => undefined);
      }
    } finally {
      await extension.cleanup?.();
    }
  });
});

describe("Remember runtime extension registration", () => {
  it("registers the loopback endpoint for a writable store", async () => {
    const { store } = writableStore();
    const extension = await createMemoryRememberRuntimeExtension(store)(request());
    try {
      const servers = extension.runtimeOptions?.mcpServers as Record<string, unknown> | undefined;
      expect(servers?.[MEMORY_REMEMBER_MCP_SERVER_NAME]).toBeDefined();
    } finally {
      await extension.cleanup?.();
    }
  });

  it.each([
    ["a read-only store", { remember: async () => ({}), supportsRemember: () => false }],
    ["a store with no remember surface", { persistCompletedTurn: async () => ({}) }],
  ])("retains definition and refuses writes for %s", async (_label, store) => {
    const extension = await createMemoryRememberRuntimeExtension(store as never)(request());
    expect(extension.runtimeOptions?.hostCapabilities).toEqual({ Remember: { available: false, reason: "memory_write_unavailable" } });
    expect((await callRemember(store as never, "Must not be stored")).result.isError).toBe(true);
    await extension.cleanup?.();
  });

  it("retains definition for a real store opened read-only", async () => {
    const { dir, store } = writableStore();
    await store.remember("conv-1", "Seeded so the read-only open has canonical parity.");
    const readOnly = createBujoMemoryStore({ root: dir, readOnly: true, clock: () => FIXED });
    stores.push(readOnly);

    const extension = await createMemoryRememberRuntimeExtension(readOnly as never)(request());
    expect(extension.runtimeOptions?.hostCapabilities).toEqual({ Remember: { available: false, reason: "memory_write_unavailable" } });
    await extension.cleanup?.();
  });
});
