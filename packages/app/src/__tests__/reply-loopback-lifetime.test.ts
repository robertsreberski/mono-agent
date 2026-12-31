import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { createConversationHarness, createConversationResponder, createInMemoryHistoryStore } from "@mono-agent/conversation";
import { createReplyArtifactService } from "../artifacts/reply-artifacts.js";
import { composeRuntimeOptionExtensions } from "../composition/runtime-option-extensions.js";

it("publishes before run-output cleanup without a loopback and keeps references and feedback separate from history", async () => {
  const root = await mkdtemp(join(tmpdir(), "reply-lifetime-"));
  const artifactDir = join(root, "artifacts");
  const identityPath = join(root, "IDENTITY.md");
  const output = join(artifactDir, "outbound", "turn-1", "export.csv");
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
        await writeFile(output, "one,two");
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
    expect(response.parts).toMatchObject([{ type: "attachment", name: "export.csv" }]);
    expect(response.text).toBe(`Ready ![Data](reply-part:${response.parts![0]!.id}) ![Missing](reply-part:failed-not_found)`);
    await expect(access(output)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await historyStore.load("web:thread")).at(-1)?.content).toBe(authored);
    expect(prompts[0]).toContain(`Save files under ${root}`);
    expect(prompts[0]).toContain("```mermaid");
    expect(prompts[0]).not.toContain(".html");
    await respond("web:elsewhere");
    await respond("web:thread");
    await respond("web:thread");
    expect(prompts[1]).not.toContain("Couldn't attach");
    expect(prompts[2]).toContain("Couldn't attach in your previous reply: ![Missing](tmp/gone.png) (file not found).");
    expect(prompts[3]).not.toContain("Couldn't attach");
    expect(JSON.stringify(await historyStore.load("web:thread"))).not.toContain("Couldn't attach");
  } finally {
    await harness.dispose?.();
    await rm(root, { recursive: true, force: true });
  }
});
