import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { createConversationHarness, createConversationResponder, createInMemoryHistoryStore } from "@mono-agent/conversation";
import { createReplyArtifactService, replyArtifactStorageBudgetFor } from "../artifacts/reply-artifacts.js";
import { composeRuntimeOptionExtensions } from "../composition/runtime-option-extensions.js";

it("publishes before run-output cleanup without a loopback and keeps references and feedback separate from history", async () => {
  const root = await mkdtemp(join(tmpdir(), "reply-lifetime-"));
  const artifactDir = join(root, "artifacts");
  const identityPath = join(root, "IDENTITY.md");
  const runOutput = join(artifactDir, "outbound", "turn-1");
  const output = join(runOutput, "export.html");
  const sibling = join(runOutput, "plot.svg");
  const authored = `Ready ![Data](<${output}>) ![Missing](tmp/gone.png)`;
  const historyStore = createInMemoryHistoryStore();
  const files = createReplyArtifactService({ channelId: "tui", artifactDir, workspace: root });
  const observe = vi.fn();
  const prompts: string[] = [];
  let turns = 0;
  const harness = createConversationHarness({
    identityPath, historyStore,
    createRunId: () => `turn-${++turns}`,
    model: { provider: "faux", model: "fixture", reference: "faux:fixture" },
    runtimeOptions: { mcpServers: { target: { type: "stdio", command: "target" } } },
    mcpRequestContext: { serverNames: ["target"], runOutputRoot: join(artifactDir, "outbound") },
    replyGuidanceForRequest: files.promptForRequest,
    runtimeOptionsForRequest: composeRuntimeOptionExtensions([files.createExtension, () => ({ onReply: observe })])!,
    runtime: {
      async run(_prompt, options) {
        expect(Object.keys(options.mcpServers ?? {})).toEqual(["target"]);
        prompts.push(JSON.stringify(options.messages?.at(-1)));
        if (prompts.length > 1) return { text: "Okay" };
        await writeFile(output, '<img alt="Trend" src="plot.svg">');
        await writeFile(sibling, "<svg/>");
        return { text: authored };
      },
    },
  });
  const responder = files.wrapResponder(createConversationResponder({ harness }));
  const respond = (conversationId: string) => responder.respond({
    conversationId, metadata: { source: "web" }, text: "Status?", abortSignal: new AbortController().signal,
  }, { async append() {} });
  try {
    await writeFile(identityPath, "You are a fictional agent.");
    const response = await respond("web:thread");
    expect(observe).toHaveBeenCalledWith(authored);
    expect(response.parts).toMatchObject([{ type: "attachment", name: "export.html", mediaType: "text/html" }]);
    const part = response.parts?.[0];
    if (part?.type !== "attachment") throw new Error("Expected a published page");
    expect(response.text).toBe(`Ready ![Data](reply-part:${part.id}) ![Missing](reply-part:failed-not_found)`);
    await expect(access(output)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(sibling)).rejects.toMatchObject({ code: "ENOENT" });
    const { body } = await files.open({ conversationId: "web:thread", reference: part.reference });
    const chunks: Uint8Array[] = [];
    for await (const chunk of body) chunks.push(chunk);
    expect(Buffer.concat(chunks).toString()).toBe('<img alt="Trend" src="data:image/svg+xml;base64,PHN2Zy8+">');
    expect((await historyStore.load("web:thread")).at(-1)?.content).toBe(authored);
    expect(prompts[0]).toContain(`Save files under ${root}`);
    expect(prompts[0]).toContain("```mermaid");
    expect(prompts[0]).toContain("`.html` file runs as a live sandboxed page");
    expect(prompts[0]).not.toContain("`mono-agent-visuals`");
    await respond("web:elsewhere");
    await respond("web:thread");
    await respond("web:thread");
    expect(prompts[1]).not.toContain("Couldn't attach");
    expect(prompts[2]).toContain("Host note: Couldn't attach in your previous reply: ![Missing](tmp/gone.png) (file not found).");
    expect(prompts[3]).not.toContain("Couldn't attach");
    expect(JSON.stringify(await historyStore.load("web:thread"))).not.toContain("Couldn't attach");
  } finally {
    await harness.dispose?.();
    await rm(root, { recursive: true, force: true });
  }
});

it.each([false, true])("offers the installed guide through the live skill index (ReadSkill denied=%s)", async (denied) => {
  const root = await mkdtemp(join(tmpdir(), "reply-visual-skill-"));
  const identityPath = join(root, "IDENTITY.md");
  const skillsRoot = join(root, "custom-skills");
  const files = createReplyArtifactService({ channelId: "tui", artifactDir: join(root, "artifacts"), workspace: root });
  const runtime = vi.fn(async () => ({ text: "Okay" }));
  const harness = createConversationHarness({
    identityPath, skillsRoot, skillDisclosure: "index",
    model: { provider: "faux", model: "fixture", reference: "faux:fixture" },
    toolPolicy: { allowedTools: ["*"], disallowedTools: denied ? ["ReadSkill"] : [] },
    replyGuidanceForRequest: files.promptForRequest,
    runtime: { run: runtime },
  });
  const run = () => harness.run({ conversationId: "web:thread", userMessage: "Status?",
    metadata: { source: "web" }, abortSignal: new AbortController().signal });
  try {
    await writeFile(identityPath, "You are a fictional agent.");
    await mkdir(skillsRoot);
    await run();
    expect(runtime).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      messages: expect.arrayContaining([expect.objectContaining({ content: expect.stringContaining("live sandboxed page") })]),
    }));
    const guideSentence = "Before writing an `.html` page, load the `mono-agent-visuals` skill once: it has the page rules, the kit's classes and examples to copy.";
    expect(JSON.stringify(runtime.mock.lastCall)).not.toContain(guideSentence);
    const folder = join(skillsRoot, "mono-agent-visuals");
    await mkdir(folder);
    await writeFile(join(folder, "SKILL.md"), "Guide to visual replies.");
    await run();
    expect(runtime).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      skills: [{ name: "mono-agent-visuals", description: "Guide to visual replies." }],
    }));
    if (denied) expect(JSON.stringify(runtime.mock.lastCall)).not.toContain(guideSentence);
    else expect(JSON.stringify(runtime.mock.lastCall)).toContain(guideSentence);
  } finally {
    await harness.dispose?.();
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps a prompt-only note across failed and cancelled turns until an answer replaces or clears it", async () => {
  const root = await mkdtemp(join(tmpdir(), "reply-feedback-"));
  const identityPath = join(root, "IDENTITY.md");
  const files = createReplyArtifactService({ channelId: "slack", workspace: root, artifactDir: join(root, "artifacts") });
  const prompts: string[] = [];
  const harness = createConversationHarness({
    identityPath, historyStore: createInMemoryHistoryStore(),
    model: { provider: "faux", model: "fixture", reference: "faux:fixture" },
    session: { mode: "continuous", idleTimeoutMs: 60_000, supportsResume: true },
    runtimeOptionsForRequest: files.createExtension,
    runtime: {
      async run(_prompt, options) {
        prompts.push(JSON.stringify(options.messages?.at(-1)));
        switch (prompts.length) {
          case 1: return { text: "![First](missing.png)", providerSessionId: "stale" };
          case 2: return { failureKind: "session_not_found", error: "gone" };
          case 3: throw new Error("provider unavailable");
          case 4: return { cancelled: true };
          case 5: return { text: "![Second](other.png)" };
          default: return { text: "Done" };
        }
      },
    },
  });
  const responder = files.wrapResponder(createConversationResponder({ harness }));
  const respond = () => responder.respond({ conversationId: "thread", text: "Status?", abortSignal: new AbortController().signal },
    { async append() {} });
  try {
    await writeFile(identityPath, "You are a fictional agent.");
    await respond();
    await expect(respond()).rejects.toThrow();
    await expect(respond()).rejects.toThrow();
    await respond();
    await respond();
    await respond();
    expect(prompts).toHaveLength(7); // Six turns, including a failed resume and its cold retry.
    for (const prompt of prompts.slice(1, 5)) expect(prompt).toContain("Host note: Couldn't attach in your previous reply: ![First]");
    expect(prompts[5]).toContain("Host note: Couldn't attach in your previous reply: ![Second]");
    expect(prompts[5]).not.toContain("![First]");
    expect(prompts[6]).not.toContain("Couldn't attach");
  } finally {
    await harness.dispose?.();
    await rm(root, { recursive: true, force: true });
  }
});

it("binds a queued continuous turn's files to its own responder context, not the turn draining the queue", async () => {
  const root = await mkdtemp(join(tmpdir(), "reply-queue-"));
  const identityPath = join(root, "IDENTITY.md");
  const artifactDir = join(root, "artifacts");
  const storageBudget = replyArtifactStorageBudgetFor(artifactDir);
  const files = createReplyArtifactService({ channelId: "tui", workspace: root, artifactDir, storageBudget });
  const harness = createConversationHarness({
    identityPath, historyStore: createInMemoryHistoryStore(),
    model: { provider: "faux", model: "fixture", reference: "faux:fixture" },
    session: { mode: "continuous", idleTimeoutMs: 60_000, supportsResume: true },
    runtimeOptionsForRequest: files.createExtension,
    runtime: { run: vi.fn().mockResolvedValueOnce({ text: "First" }).mockResolvedValueOnce({ text: "![Data](file.csv)" }) },
  });
  const responder = files.wrapResponder(createConversationResponder({
    harness, rollover: "daily", rolloverTimezone: "UTC", now: () => new Date("2025-01-02T12:00:00Z"),
  }));
  const respond = (conversationId: string) => responder.respond({
    conversationId, metadata: { source: "web" }, text: "Status?", abortSignal: new AbortController().signal,
  }, { async append() {} });
  try {
    await writeFile(identityPath, "You are a fictional agent.");
    await writeFile(join(root, "file.csv"), "a,b");
    // Distinct serialization keys, but both daily IDs resolve to the same warm-session queue.
    const [first, second] = await Promise.all([respond("web:thread"), respond("web:thread#2025-01-02#2025-01-02")]);
    expect(first.parts).toBeUndefined();
    expect(second.parts).toMatchObject([{ type: "attachment", name: "file.csv" }]);
    const id = second.parts![0]!.id;
    expect(second.text).toBe(`![Data](reply-part:${id})`);
    await storageBudget.runExclusive(async (protectedFile) => expect(protectedFile("reply-files", id)).toBe(false));
  } finally {
    await harness.dispose?.();
    await rm(root, { recursive: true, force: true });
  }
});
