// Delegated-turn budget notes through the real Pi-native harness, driven by
// pi-ai's faux provider. A note is a request-only projection: the provider
// sees it on a tool result, while runtime events, the durable journal and
// later turns keep the canonical tool output.

import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { afterAll, describe, expect, it } from "vitest";
import { generateEngineTurnResponse } from "../../execution/pi/run.js";
import { disposeProviderSession } from "../../runtime/session-fanout.js";
import { createToolContext } from "../../tools/shared/tool-context.js";

const workspace = mkdtempSync(join(tmpdir(), "budget-notes-"));
writeFileSync(join(workspace, "notes.txt"), "Fictional notes.\n");
// A 1x1 PNG so Read returns an image block.
writeFileSync(join(workspace, "pixel.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64"));
afterAll(() => rmSync(workspace, { recursive: true, force: true }));

const NOTE = /\[Host budget note as of [^\]]+\]/u;
const hasNote = (value: unknown) => NOTE.test(JSON.stringify(value));
type ToolResult = { role: "toolResult"; toolCallId: string; isError: boolean; content: Array<{ type: string; text?: string; data?: string }> };
const toolResults = (context: TranscriptContext) => context.messages.filter((message) => message.role === "toolResult") as unknown as ToolResult[];

/** Script `calls` tool turns then a text answer, capturing every request context. */
async function run(calls: Array<ReturnType<typeof fauxToolCall>>, overrides: Record<string, unknown>) {
  const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-model", input: ["text", "image"] }], tokensPerSecond: undefined! });
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const contexts: TranscriptContext[] = [];
  faux.setResponses([
    ...calls.map((call) => (context: TranscriptContext) => {
      contexts.push(structuredClone(context));
      return fauxAssistantMessage([call], { stopReason: "toolUse" });
    }),
    (context: TranscriptContext) => { contexts.push(structuredClone(context)); return fauxAssistantMessage([fauxText("Done.")]); },
  ]);
  const events: any[] = [];
  const result = await generateEngineTurnResponse("system", {
    model: { provider: model.provider, model: model.id, reference: `${model.provider}:${model.id}` },
    piResolvedModel: model,
    piResolvedModels: models,
    effort: "none",
    messages: [{ role: "user", content: "Summarize the fictional notes" }],
    allowedTools: ["Read", "WebFetch"],
    toolContext: createToolContext({ workspace }),
    onEvent: (event: unknown) => events.push(structuredClone(event)),
    ...overrides,
  } as never);
  return { result, contexts, events };
}

const read = (id: string, file = "notes.txt") => fauxToolCall("Read", { file_path: file }, { id });
const recordedToolResults = (events: any[]) => events.filter((event) => event.type === "user")
  .flatMap((event) => event.message.content).filter((part: any) => part.type === "tool_result");

function journalBytes(root: string): string {
  const files: string[] = [];
  const walk = (dir: string) => { for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) walk(join(dir, entry.name)); else if (entry.name.endsWith(".jsonl")) files.push(join(dir, entry.name));
  } };
  walk(root);
  return files.map((file) => readFileSync(file, "utf8")).join("\n");
}

describe("Pi-native delegated budget notes", () => {
  it("show the provider a note while events and the journal keep canonical JSON, error and image results", async () => {
    const sessionsRoot = mkdtempSync(join(tmpdir(), "budget-notes-sessions-"));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response("<html><body>Fictional page</body></html>", { status: 200, headers: { "content-type": "text/html" } });
    let sessionId: string | undefined;
    try {
      // maxTurns 8: notes fall on turn 4 (half left), 6 (a quarter) and 7 (last readable).
      const { result, contexts, events } = await run([
        read("r1"), read("r2"), read("r3"),
        fauxToolCall("WebFetch", { url: "https://example.test/page" }, { id: "fetch" }),
        read("r5"),
        read("missing", "fictional-missing.txt"),
        read("image", "pixel.png"),
      ], { maxTurns: 8, sessionsRoot, sessionKeepAlive: true,
        turnBudget: { deadlineAt: Date.now() + 3_600_000, limitedBy: "turn_timeout" } });
      sessionId = result.providerSessionId;
      expect(result).toMatchObject({ text: "Done.", error: null });
      expect(result.diagnostics).toMatchObject({ max_turns_hit: false, turn_count: 8 });

      const seen = toolResults(contexts.at(-1)!);
      expect(seen.map((message) => message.toolCallId)).toEqual(["r1", "r2", "r3", "fetch", "r5", "missing", "image"]);
      expect(seen.map(hasNote)).toEqual([false, false, false, true, false, true, true]);
      const [fetched, missing, image] = [seen[3]!, seen[5]!, seen[6]!];
      expect(fetched.content.at(-1)!.text).toMatch(/^\[Host budget note as of .*: (59m \d+s|1h 0m) of turn time left \(deadline .*\); 4 of 8 turns used, 4 left\.\]$/u);
      expect(() => JSON.parse(fetched.content[0]!.text!)).not.toThrow();
      expect(missing.isError).toBe(true);
      expect(missing.content.at(-1)!.text).toContain("6 of 8 turns used, 2 left");
      expect(image.content[0]!.type).toBe("image");
      expect(image.content.at(-1)!.text).toContain("7 of 8 turns used; the next response is the last turn");
      // Facts, not instructions.
      expect(JSON.stringify(seen)).not.toMatch(/checkpoint|pace/iu);

      // A projected note keeps identical bytes in every later request of the run.
      const fetchedIn = (context: TranscriptContext) => JSON.stringify(toolResults(context)[3]);
      for (const context of contexts.slice(5)) expect(fetchedIn(context)).toBe(fetchedIn(contexts.at(-1)!));

      // Canonical evidence never carries the note.
      const recorded = recordedToolResults(events);
      expect(recorded).toHaveLength(7);
      expect(recorded.some(hasNote)).toBe(false);
      const recordedFetch = recorded.find((part: any) => part.tool_use_id === "fetch");
      expect(() => JSON.parse(recordedFetch.content)).not.toThrow();
      expect(recorded.find((part: any) => part.tool_use_id === "missing").is_error).toBe(true);
      expect(hasNote(result.events)).toBe(false);
      expect(journalBytes(sessionsRoot)).not.toMatch(/Host budget note/u);
      expect(journalBytes(sessionsRoot)).toContain("Fictional notes.");

      // The next turn on the same session, reusing a tool id, sees no stale note.
      const next = await run([read("r1")], { maxTurns: 2, sessionsRoot, sessionId, sessionKeepAlive: true,
        messages: [{ role: "user", content: "Check the fictional notes again" }],
        turnBudget: { deadlineAt: Date.now() + 3_600_000, limitedBy: "turn_timeout" } });
      expect(next.result).toMatchObject({ text: "Done.", error: null });
      const first = toolResults(next.contexts[0]!);
      expect(first).toHaveLength(7);
      expect(first.some(hasNote)).toBe(false);
      const last = toolResults(next.contexts.at(-1)!);
      expect(last.map((message) => message.toolCallId)).toEqual(["r1", "r2", "r3", "fetch", "r5", "missing", "image", "r1"]);
      expect(last.map(hasNote)).toEqual([false, false, false, false, false, false, false, true]);
      expect(last.at(-1)!.content.at(-1)!.text).toContain("1 of 2 turns used; the next response is the last turn");
      expect(journalBytes(sessionsRoot)).not.toMatch(/Host budget note/u);
    } finally {
      globalThis.fetch = originalFetch;
      if (sessionId) await disposeProviderSession(sessionId);
      rmSync(sessionsRoot, { recursive: true, force: true });
    }
  });

  it("stay silent between thresholds", async () => {
    const { contexts } = await run([read("a"), read("b"), read("c"), read("d"), read("e")], {
      maxTurns: 8,
      turnBudget: { deadlineAt: Date.now() + 3_600_000, limitedBy: "job_runtime", jobDeadlineAt: Date.now() + 3_700_000 },
    });
    // Turn 4 of 8 crosses half; turn 5 (3 left) crosses no new threshold.
    expect(toolResults(contexts.at(-1)!).map(hasNote)).toEqual([false, false, false, true, false]);
  });

  it("are never added to an ordinary turn without a delegated budget", async () => {
    const { contexts } = await run([read("a"), read("b")], { maxTurns: 3 });
    expect(contexts.some(hasNote)).toBe(false);
  });
});
