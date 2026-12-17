import { MAX_NOTIFICATION_QUESTION_SCAN_LENGTH, redactWebPushQuestionSource, WEB_PUSH_PREVIEW_CODE_POINTS, WEB_PUSH_WARNING_MARKER, webPushPreview } from "./push-preview.js";

export const INPUT_NEEDED_MARKER = "❓ ";
const THREAD_TAG_PREFIX = "mono-agent-thread-";

export const notificationThreadTag = (threadId: string): string => `${THREAD_TAG_PREFIX}${threadId}`;

type ReplyPart = { readonly type: string; readonly text?: string; readonly options?: readonly string[] };
type Reply =
  | { readonly parts: readonly ReplyPart[]; readonly text?: never }
  | { readonly text: string; readonly parts?: never };
export type NotificationInput = {
  readonly threadTitle?: string | undefined;
  readonly agentLabel?: string | undefined;
  readonly multipleAgents?: boolean;
} & (
  | ({ readonly kind: "response.ready"; readonly triggerKind?: string | undefined } & Reply)
  | { readonly kind: "input.required"; readonly question: string; readonly header: string; readonly questionIndex: number; readonly questionCount: number }
  | { readonly kind: "run.failed"; readonly error?: string | undefined }
  | { readonly kind: "run.interrupted"; readonly agentRestart?: boolean }
  | { readonly kind: "run.cancelled" | "test" }
);

export function formatNotification(input: NotificationInput): { readonly title: string; readonly body: string } | undefined {
  if (input.kind === "run.cancelled") return undefined;
  if (input.kind === "test") return {
    title: "Notifications are on",
    body: "You'll be notified when an agent replies or needs your input.",
  };

  const title = previewNotificationTitle(input.threadTitle) || previewNotificationTitle(input.agentLabel) || "mono-agent";
  const agent = input.multipleAgents ? webPushPreview(input.agentLabel, "", { maxCodePoints: 40 }) : "";
  const label = agent ? `${agent} ` : "";
  if (input.kind === "input.required") {
    const prefix = agent ? `${label}needs your answer: ` : "Needs your answer: ";
    const suffix = input.questionCount > 1 ? ` (${input.questionIndex + 1} of ${input.questionCount})` : "";
    const question = webPushPreview(input.question, "", { maxCodePoints: remaining(prefix, suffix) }) ||
      webPushPreview(input.header, "Open the conversation to answer.", { maxCodePoints: remaining(prefix, suffix) });
    return { title: previewNotificationTitle(title, INPUT_NEEDED_MARKER, "mono-agent"), body: webPushPreview(prefix + question + suffix) };
  }
  if (input.kind === "run.failed") return {
    title: previewNotificationTitle(title, WEB_PUSH_WARNING_MARKER, "mono-agent"),
    body: webPushPreview(`${agent || "Run"} stopped with an error: ${webPushPreview(input.error, "Open the conversation for details.")}`),
  };
  if (input.kind === "run.interrupted") return {
    title: previewNotificationTitle(title, WEB_PUSH_WARNING_MARKER, "mono-agent"),
    body: `${agent ? `${label}was interrupted` : "Interrupted"} ${input.agentRestart ? "by an agent restart" : "when the web service stopped"}. Open to continue.`,
  };
  if (input.kind !== "response.ready") return undefined;

  const text = input.text ?? input.parts.flatMap((part) => part.type === "text" && part.text ? [part.text] : []).join("\n\n");
  const quickReplies = input.parts?.find((part) => part.type === "reply_options" && part.options?.length)?.options;
  const detected = closingQuestion(text);
  const trigger = humanizeTrigger(input.triggerKind);
  if (detected || quickReplies) {
    const prefix = detected ? (agent ? `${label}asks: ` : "Asks: ")
      : (agent ? `${label}offers quick replies: ` : "Quick replies: ");
    const question = detected ? webPushPreview(detected.text, "Open the conversation to answer.", {
      lastSentence: true, maxCodePoints: remaining(prefix),
    }) : "";
    const options = (quickReplies ?? detected?.options ?? []).slice(0, 2).map((option) => webPushPreview(option, ""));
    let body = prefix + question;
    for (const option of options) {
      if (!option) continue;
      const addition = `${body !== prefix ? " · " : ""}${option}`;
      if (remaining(body, addition) < 0) break;
      body += addition;
    }
    if (body === prefix) body = agent ? `${label}offers quick replies. Open to choose.` : "Quick replies are available. Open to choose.";
    const origin = trigger ? ` · ${trigger}` : "";
    if (remaining(body, origin) >= 0) body += origin;
    return { title: previewNotificationTitle(title, INPUT_NEEDED_MARKER, "mono-agent"), body: webPushPreview(body) };
  }
  const prefix = `${trigger ? `${trigger} · ` : ""}${agent ? `${agent}: ` : ""}`;
  const preview = webPushPreview(text, "Open the conversation to view the reply.", { reply: true });
  return { title, body: webPushPreview(prefix + preview) };
}

/**
 * The Inbox row's preview for the same logical notification.
 *
 * The row draws the agent, conversation title and kind beside it, so the
 * preview never repeats the agent label. A blocking question is previewed as
 * the question alone: a "Needs your answer" prefix would keep claiming a
 * pending action after the question was answered elsewhere.
 */
export function formatInboxPreview(input: NotificationInput): string | undefined {
  if (input.kind === "input.required") {
    const suffix = input.questionCount > 1 ? ` (${input.questionIndex + 1} of ${input.questionCount})` : "";
    const question = webPushPreview(input.question, "", { maxCodePoints: remaining(suffix) })
      || webPushPreview(input.header, "Open the conversation to see the question.", { maxCodePoints: remaining(suffix) });
    return webPushPreview(question + suffix);
  }
  // The row names the automation itself, so the preview drops that prefix too.
  return formatNotification({ ...input, multipleAgents: false, ...(input.kind === "response.ready" ? { triggerKind: undefined } : {}) })?.body;
}

/**
 * The outbox receives the formatted title. Preserve only the original status
 * marker: the final preview pass can decode nested entities in the title text.
 */
export function previewQueuedNotificationTitle(title: string): string {
  const marker = title.startsWith(INPUT_NEEDED_MARKER) ? INPUT_NEEDED_MARKER
    : title.startsWith(WEB_PUSH_WARNING_MARKER) ? WEB_PUSH_WARNING_MARKER : "";
  return previewNotificationTitle(title.slice(marker.length), marker, "mono-agent");
}

/** Strip reserved markers after preview normalization, which can reveal them. */
function previewNotificationTitle(value: unknown, marker = "", fallback = ""): string {
  const plain = webPushPreview(value, "", { maxCodePoints: remaining(marker) })
    .replace(/^(?:[❓⚠][\uFE0E\uFE0F]?\s*)+/u, "");
  return marker + (plain || fallback);
}

function remaining(...strings: string[]): number {
  return WEB_PUSH_PREVIEW_CODE_POINTS - strings.reduce((length, text) => length + [...text].length, 0);
}

function humanizeTrigger(value: string | undefined): string {
  const kind = webPushPreview(value, "", { maxCodePoints: 24 });
  if (kind === "cron") return "Scheduled";
  return kind.charAt(0).toUpperCase() + kind.slice(1);
}

// Deliberately only classify a trailing prose question or one introducing a
// final, simple option list. Do not look back through a code/quote block or parse
// a truncated tail that might have started inside such a block.
function closingQuestion(text: string): { text: string; options: string[] } | undefined {
  if (text.length > MAX_NOTIFICATION_QUESTION_SCAN_LENGTH || !text.includes("?")) return undefined;
  const lines = redactWebPushQuestionSource(text).trimEnd().split(/\r?\n/u);
  let fence: string | undefined;
  let verbatim = false;
  let quoted = false;
  const excluded = lines.map((line) => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fence) {
      if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = undefined;
      return true;
    }
    if (marker) { fence = marker[1]; return true; }
    if (verbatim || /^\s*<\s*(?:pre|code|blockquote)\b/iu.test(line)) {
      verbatim = !/<\/\s*(?:pre|code|blockquote)\s*>/iu.test(line);
      return true;
    }
    if (!line.trim()) quoted = false;
    if (/^ {0,3}>/u.test(line)) quoted = true;
    return quoted || /^(?: {4}|\t)/u.test(line);
  });

  let index = lines.length - 1;
  const options = [];
  for (; index >= 0; index -= 1) {
    if (excluded[index]) break;
    const line = lines[index]!;
    const item = /^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+(\S.*)$/u.exec(line);
    if (item) options.push(item[1]!);
    else if (line.trim()) break;
  }
  const last = lines[index]?.trim();
  if (!last || excluded[index] || !/\?(?:\*{1,3}|_{1,3})?$/u.test(last) || /^(?:#{1,6}\s|["“‘'`])/u.test(last) || /https?:\/\/\S+\?$/iu.test(last)) return undefined;
  const paragraph = [last];
  for (let prior = index - 1; prior >= 0 && !excluded[prior]; prior -= 1) {
    const line = lines[prior]!.trim();
    if (!line || /^(?:#{1,6}\s|\||[-+*]\s|\d+[.)]\s)/u.test(line)) break;
    paragraph.push(line);
  }
  return { text: paragraph.reverse().join("\n"), options: options.reverse() };
}
