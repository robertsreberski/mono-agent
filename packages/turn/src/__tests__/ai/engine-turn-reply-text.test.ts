import { describe, expect, it } from "vitest";
import { APP_REPLY_PRESENTATION } from "../../tools/mcp/reply-presentation.js";
import { finalReplyText, hasTerminalReplyPresentationBatch, isReplyPresentationTool, replyChainText } from "../../execution/pi/reply-text.js";

const assistant = (text: string, ...names: string[]) => ({
  role: "assistant",
  content: [
    { type: "text", text },
    ...names.map((name) => ({ type: "toolCall", name })),
  ],
});

const select = (messages: ReturnType<typeof assistant>[]) => finalReplyText(messages, ["Unrelated narration", "Approve option A", "Saved."]);

describe("final reply text", () => {
  it("keeps text before SuggestReplies followed by final text in order", () => {
    expect(select([assistant("Approve option A", "SuggestReplies"), assistant("Saved.")]))
      .toBe("Approve option A\n\nSaved.");
  });

  it("uses presentation prose for an empty final message, not earlier narration", () => {
    expect(select([
      assistant("Unrelated narration", "Bash"),
      assistant("Approve option A", "SuggestReplies"),
      assistant(""),
    ])).toBe("Approve option A");
  });

  it.each(["SuggestReplies", "ProposeRestart"])(
    "lets %s end without repeating prior prose, or add new prose when needed", (name) => {
      expect(select([
        assistant("Checking the draft.", "Read"),
        assistant("The draft is ready.", name),
        assistant(""),
      ])).toBe("The draft is ready.");
      expect(select([
        assistant("The draft is ready.", name),
        assistant("An offline copy is available too."),
      ])).toBe("The draft is ready.\n\nAn offline copy is available too.");
      expect(select([
        assistant("", name),
        assistant("The draft is ready."),
      ])).toBe("The draft is ready.");
      // Progress before an ordinary tool is not an answer. An empty
      // presentation call must still allow the actual answer afterward.
      expect(select([
        assistant("Checking the draft.", "Read"),
        assistant("", name),
        assistant("The draft is ready."),
      ])).toBe("The draft is ready.");
    },
  );

  it("skips a retried failed partial inside the presentation chain", () => {
    const partial = { ...assistant("Fictional partial", "SuggestReplies"), stopReason: "error", errorMessage: "WebSocket error" };
    expect(select([assistant("Approve option A", "SuggestReplies"), partial, assistant("Saved.")]))
      .toBe("Approve option A\n\nSaved.");
    expect(select([partial])).toBe("Fictional partial");
  });

  it("does not promote ordinary tool narration", () => {
    expect(select([assistant("Unrelated narration", "Bash"), assistant("Saved.")])).toBe("Saved.");
  });

  it("stops the chain at a non-presentation tool message", () => {
    expect(select([
      assistant("Excluded", "SuggestReplies"),
      assistant("Unrelated narration", "Read"),
      assistant("Approve option A", "ProposeRestart"),
      assistant("Restart proposed", "ProposeRestart", "SuggestReplies"),
      assistant("Saved."),
    ])).toBe("Approve option A\n\nRestart proposed\n\nSaved.");
  });

  it.each(["SuggestReplies", "ProposeRestart"])("accepts MCP-qualified %s", (name) => {
    expect(select([assistant("Approve option A", `mcp__reply_server__${name}`), assistant("Saved.")]))
      .toBe("Approve option A\n\nSaved.");
  });

  it("stops at a mixed tool message", () => {
    expect(select([assistant("Excluded", "SuggestReplies", "Bash"), assistant("Saved.")])).toBe("Saved.");
  });

  it("does not extend a terminal message that calls an ordinary tool", () => {
    expect(select([assistant("Excluded", "SuggestReplies"), assistant("Saved.", "Bash")])).toBe("Saved.");
  });

  it("extends a terminal message that only calls presentation tools", () => {
    expect(select([assistant("Approve option A", "SuggestReplies"), assistant("Saved.", "ProposeRestart")]))
      .toBe("Approve option A\n\nSaved.");
  });

  it("stops at an earlier message without tools", () => {
    expect(select([assistant("Excluded"), assistant("Saved.")])).toBe("Saved.");
  });

  it("skips empty text in a presentation chain", () => {
    expect(select([
      assistant("Approve option A", "SuggestReplies"),
      assistant("", "ProposeRestart"),
      assistant(""),
    ])).toBe("Approve option A");
  });

  it("reads the presentation answer chain without falling back to narration", () => {
    const narration = assistant("Reading the draft…", "Read");
    const presentation = assistant("", "SuggestReplies");
    expect(replyChainText([narration, presentation])).toBe("");
    expect(finalReplyText([narration, presentation], ["Reading the draft…"])).toBe("Reading the draft…");
    expect(replyChainText([narration, assistant("The draft is ready.", "SuggestReplies"), presentation]))
      .toBe("The draft is ready.");
  });

  it("preserves the existing stream fallback when the chain has no text", () => {
    expect(select([assistant("Unrelated narration", "Bash"), assistant("")]))
      .toBe("Unrelated narrationApprove option ASaved.");
    expect(finalReplyText([], [])).toBe("");
  });

  it.each(["Bash", "FinishSilently", "StructuredOutput", "AskUser", "PublishReplyFile",
    "mcp__mono-agent-reply-artifacts__PublishReplyFile", "other__SuggestReplies", "mcp__reply__SuggestRepliesExtra"])(
    "does not classify %s as presentation", (name) => {
      expect(isReplyPresentationTool(name)).toBe(false);
    },
  );
});


describe("settled reply-presentation batch", () => {
  const name = "mcp__trusted__ProposeRestart";
  const call = { type: "toolCall", name, id: "file" };
  const tool = { name, description: "Publish a fictional file", parameters: {}, execute: async () => {} };
  const tools = [{ ...tool, [APP_REPLY_PRESENTATION]: true as const }];
  const batch = { role: "assistant", stopReason: "toolUse", content: [call] };
  const result = { role: "toolResult", toolName: name, toolCallId: call.id, isError: false };

  it("matches qualified names only on the trusted loadout and with matching settled results", () => {
    expect(hasTerminalReplyPresentationBatch([batch, result], tools)).toBe(true);
    expect(hasTerminalReplyPresentationBatch([batch, result], [tool])).toBe(false);
    expect(hasTerminalReplyPresentationBatch([batch], tools)).toBe(false);
    expect(hasTerminalReplyPresentationBatch([batch, { ...result, toolCallId: "another" }], tools)).toBe(false);
    expect(hasTerminalReplyPresentationBatch([batch, { ...result, isError: true }], tools)).toBe(false);
  });

  it.each([{ role: "user" }, { role: "assistant" }])("does not count a prior batch after a $role message", (later) => {
    expect(hasTerminalReplyPresentationBatch([batch, result, later], tools)).toBe(false);
  });
});
