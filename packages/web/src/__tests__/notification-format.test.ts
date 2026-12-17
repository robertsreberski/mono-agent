import { describe, expect, it } from "vitest";

import { formatInboxPreview, formatNotification } from "../notification-format.js";
import { MAX_NOTIFICATION_QUESTION_SCAN_LENGTH } from "../push-preview.js";

const context = { threadTitle: "Quarterly budget review", agentLabel: "Atlas", multipleAgents: true };
const reply = (text: string) => formatNotification({ ...context, kind: "response.ready", text });

describe("conversation notification formatting", () => {
  it("leads with the conversation and shows the agent only in a multi-agent console", () => {
    expect(reply("The draft is ready.")).toEqual({ title: context.threadTitle, body: "Atlas: The draft is ready." });
    expect(formatNotification({ ...context, multipleAgents: false, kind: "response.ready", text: "The draft is ready." }))
      .toEqual({ title: context.threadTitle, body: "The draft is ready." });
    expect(formatNotification({ ...context, threadTitle: " <b></b> ", kind: "response.ready", text: "Ready" })?.title).toBe("Atlas");
    expect(formatNotification({ kind: "response.ready", text: "Ready" })?.title).toBe("mono-agent");
    expect(reply(" ")?.body).toBe("Atlas: Open the conversation to view the reply.");
  });

  it.each(["❓", "❓️", "⚠", "⚠️", "⚠️ ❓", "&#10067;"])("reserves title markers (%s) for the formatter", (marker) => {
    const marked = { ...context, threadTitle: `${marker} ${context.threadTitle}` };
    expect(formatNotification({ ...marked, kind: "response.ready", text: "Ready" })?.title).toBe(context.threadTitle);
    expect(formatNotification({ ...marked, kind: "response.ready", text: "Should I continue?" })?.title).toBe(`❓ ${context.threadTitle}`);
    expect(formatNotification({ ...marked, kind: "run.failed" })?.title).toBe(`⚠️ ${context.threadTitle}`);
  });

  it("also reserves markers on the agent name used as a fallback title", () => {
    expect(formatNotification({ kind: "response.ready", text: "Draft ready.", threadTitle: "❓", agentLabel: "⚠️ Atlas" })?.title).toBe("Atlas");
  });

  it("keeps the input marker, question count and Unicode bounds with long titles and questions", () => {
    const result = formatNotification({ ...context, kind: "input.required", threadTitle: "🧪".repeat(200),
      question: "Draft ".repeat(90) + "?", header: "Review", questionIndex: 1, questionCount: 3 });
    expect(result?.title).toMatch(/^❓ 🧪+…$/u);
    expect([...(result?.title ?? "")]).toHaveLength(180);
    expect([...(result?.body ?? "")]).toHaveLength(180);
    expect(result?.body).toMatch(/^Atlas needs your answer: Draft .*… \(2 of 3\)$/u);
  });

  it("shows the blocking question, not its chip label, unless the question is empty", () => {
    const ask = { ...context, kind: "input.required" as const, question: "Who should review the draft?", header: "Reviewer", questionIndex: 0, questionCount: 1 };
    expect(formatNotification(ask)).toEqual({ title: `❓ ${context.threadTitle}`, body: "Atlas needs your answer: Who should review the draft?" });
    expect(formatNotification({ ...ask, question: " ", multipleAgents: false })?.body).toBe("Needs your answer: Reviewer");
  });

  it("extracts the last question sentence instead of the introduction", () => {
    expect(reply(`${"Over the last quarter we recorded a stable outlook. ".repeat(200)}Would you like to approve the draft?`))
      .toEqual({ title: `❓ ${context.threadTitle}`, body: "Atlas asks: Would you like to approve the draft?" });
    expect(reply("The report is ready.\n\n**Should I send it to Morgan?**")?.body).toBe("Atlas asks: Should I send it to Morgan?");
    expect(formatNotification({ kind: "response.ready", text: "Should I continue?" })?.body).toBe("Asks: Should I continue?");
  });

  it("recognizes prose questions that mention an HTML code tag", () => {
    expect(reply("Can you explain the meaning of the <code> tag?")?.body)
      .toBe("Atlas asks: Can you explain the meaning of the tag?");
  });

  it("falls back to the start of replies over the closing-question scan limit", () => {
    const result = reply(`The report is ready. ${"x".repeat(MAX_NOTIFICATION_QUESTION_SCAN_LENGTH)}\n\nWho should read it?`);
    expect(result?.title).toBe(context.threadTitle);
    expect(result?.body).toMatch(/^Atlas: The report is ready\./u);
  });

  it.each(["1. Review now\n2. Save for later", "- Review now\n- Save for later"])("keeps short options (%s)", (options) => {
    expect(reply(`The report is ready.\n\nWhat would you like to do?\n\n${options}`)?.body)
      .toBe("Atlas asks: What would you like to do? · Review now · Save for later");
  });

  it("uses quick replies even without a prose question", () => {
    expect(formatNotification({ ...context, kind: "response.ready", parts: [
      { type: "text", text: "The draft is ready." },
      { type: "reply_options", options: ["Review now", "Save for later", "Start over"] },
    ] })).toEqual({ title: `❓ ${context.threadTitle}`, body: "Atlas offers quick replies: Review now · Save for later" });
    expect(reply(`Which approach?\n- ${"x".repeat(200)}`)?.body).toBe("Atlas asks: Which approach?");
  });

  it.each([
    "Earlier: Should we ship? The decision was made.",
    "> Should we ship?\n\nWe already shipped.",
    "The previous draft said:\n\n> Should we ship?",
    "> Example below\nShould we ship?",
    "Code sample:\n```md\nShould we ship?\n```",
    "Code sample:\n~~~~md\nShould we ship?",
    "Code sample:\n\n    Should we ship?",
    "Code sample:\n<pre>\nShould we ship?",
    "Sample output: `Should we ship?`",
    "Reference: https://example.test/guide?",
    "The header reads:\n## What's next?",
    "The sample says “Should we ship?”",
  ])("does not mark quoted, code, or non-closing questions as input (%s)", (text) => {
    expect(reply(text)?.title).toBe(context.threadTitle);
  });

  it("removes headings, table pipes, separator rows, rules, and list markers", () => {
    expect(reply("# Status ###\n\n| Item | Result |\n| :--- | ---: |\n| Draft | Ready |\n\n---\n\n- [x] Reviewed\n2. Filed")?.body)
      .toBe("Atlas: Status Item Result Draft Ready Reviewed Filed");
  });

  it("keeps redaction before and after decluttering, and before extracting the closing question", () => {
    expect(reply("| Authorization: | Bearer abcdefgh\u200Bijklmnop |\n| --- | --- |\n")?.body)
      .toBe("Atlas: Authorization: [redacted]");
    expect(reply("| Password: | fictional-value |\n| --- | --- |\n")?.body).toBe("Atlas: Password: [redacted]");
    expect(reply('password: "start.\n\nCan we use secret tail?\n- Private option')?.title).toBe(context.threadTitle);
    const content = reply('password: "start.\n\nMiddle tail?"\n\nShould we continue?\n1. Review token=fictional-value\n2. Wait');
    expect(content?.body).toBe("Atlas asks: Should we continue? · Review token=[redacted] · Wait");
  });

  it.each([["cron", "Scheduled"], ["webhook", "Webhook"], ["import", "Import"]])("humanizes %s in the body", (triggerKind, label) => {
    expect(formatNotification({ ...context, kind: "response.ready", text: "Draft ready.", triggerKind }))
      .toEqual({ title: context.threadTitle, body: `${label} · Atlas: Draft ready.` });
  });

  it("drops the scheduled origin when the closing question fills the preview", () => {
    const text = "Would you like to review " + "the latest update and ".repeat(12) + "the new estimate?";
    expect(formatNotification({ ...context, kind: "response.ready", text, triggerKind: "cron" })?.body)
      .toMatch(/^Atlas asks: Would you like.*…$/u);
  });

  it("distinguishes errors, both kinds of interruption, and user cancellation", () => {
    expect(formatNotification({ ...context, kind: "run.failed", error: "Connection timed out. token=fictional-value" }))
      .toEqual({ title: `⚠️ ${context.threadTitle}`, body: "Atlas stopped with an error: Connection timed out. token=[redacted]" });
    expect(formatNotification({ ...context, kind: "run.interrupted", agentRestart: true })?.body)
      .toBe("Atlas was interrupted by an agent restart. Open to continue.");
    expect(formatNotification({ ...context, multipleAgents: false, kind: "run.interrupted" })?.body)
      .toBe("Interrupted when the web service stopped. Open to continue.");
    expect(formatNotification({ ...context, kind: "run.cancelled" })).toBeUndefined();
  });

  it("explains test notifications", () => {
    expect(formatNotification({ kind: "test" })).toEqual({
      title: "Notifications are on", body: "You'll be notified when an agent replies or needs your input.",
    });
  });
});

describe("Inbox preview formatting", () => {
  it("drops the agent label, automation prefix and any pending-action wording", () => {
    expect(formatInboxPreview({ ...context, kind: "response.ready", text: "The draft is ready." })).toBe("The draft is ready.");
    expect(formatInboxPreview({ ...context, kind: "response.ready", triggerKind: "cron", text: "Three fictional items." }))
      .toBe("Three fictional items.");
    expect(formatInboxPreview({ ...context, kind: "response.ready", text: "Draft saved.\n\nWho should review it?" }))
      .toBe("Asks: Who should review it?");
    expect(formatInboxPreview({ ...context, kind: "input.required", question: "Use the early ferry?", header: "Ferry", questionIndex: 1, questionCount: 2 }))
      .toBe("Use the early ferry? (2 of 2)");
    expect(formatInboxPreview({ ...context, kind: "input.required", question: " ", header: "", questionIndex: 0, questionCount: 1 }))
      .toBe("Open the conversation to see the question.");
    expect(formatInboxPreview({ ...context, kind: "run.failed", error: "token=secret-value broke" })).toBe("Run stopped with an error: token=[redacted] broke");
    expect(formatInboxPreview({ kind: "run.cancelled" })).toBeUndefined();
  });
});

describe("table-aware credential redaction outside replies", () => {
  const leaks = (value: string | undefined) => expect(value ?? "").not.toMatch(/fictional-(?:value|cell|header|title)/u);
  it.each([
    "| Password: | fictional-value |",
    "|Password:|fictional-value|",
    "| password | fictional-cell |",
    "| API key = | fictional-value | next |",
  ])("masks the value cell in a question, header, title and failure: %s", (row) => {
    leaks(formatNotification({ ...context, kind: "input.required", question: `Confirm this?\n${row}`, header: "", questionIndex: 0, questionCount: 1 })?.body);
    leaks(formatInboxPreview({ ...context, kind: "input.required", question: row, header: "", questionIndex: 0, questionCount: 1 }));
    leaks(formatInboxPreview({ ...context, kind: "input.required", question: " ", header: row.replace("fictional-value", "fictional-header"), questionIndex: 0, questionCount: 1 }));
    leaks(formatNotification({ ...context, threadTitle: row.replace("fictional-value", "fictional-title"), kind: "run.failed" })?.title);
    leaks(formatInboxPreview({ ...context, kind: "run.failed", error: row }));
    leaks(formatInboxPreview({ ...context, kind: "response.ready", text: `Done.\n\n${row}` }));
  });
  it("keeps ordinary table text", () => {
    expect(formatInboxPreview({ ...context, kind: "input.required", question: "| Day | Ferry |", header: "", questionIndex: 0, questionCount: 1 }))
      .toBe("| Day | Ferry |");
  });
});
