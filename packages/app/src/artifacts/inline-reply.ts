import { basename } from "node:path";
import { fromMarkdown } from "mdast-util-from-markdown";
import { formatReplyReference, type ReplyReference, type ReplyReferenceFailureCode } from "@mono-agent/contracts";
import type { ConversationHarnessRequest } from "@mono-agent/conversation";

type InlineReplyMode = "web" | "chat" | "off";

export function inlineReplyMode(
  config: { readonly channelId?: string | undefined; readonly inline?: boolean },
  request: Pick<ConversationHarnessRequest, "metadata" | "continuation">,
): InlineReplyMode {
  if (config.inline === false || request.continuation?.toolsDisabled) return "off";
  if (config.channelId === "tui" && request.metadata?.source === "web") return "web";
  if (config.channelId === "telegram" || config.channelId === "slack") return "chat";
  return "off";
}

export function inlineReplyPrompt(mode: InlineReplyMode, workspace: string, visualsSkillAvailable: boolean): string | undefined {
  if (mode === "off") return undefined;
  const intro = "Use visuals freely whenever they help: charts, diagrams, comparisons, timelines, mockups, infographics, slide decks, lessons and interactive guides. Skip them for short answers and routine coding. "
    + `Save files under ${workspace} and place each where it belongs: \`![Title](tmp/file.ext)\`, relative to that folder. `
    + "Use this form for every file you hand over, PDFs and spreadsheets included: an ordinary link to a local file sends nothing. ";
  const recipients = "Reference only files meant for everyone receiving this reply.";
  return mode === "web"
    ? intro + "Images and SVG show in place; an `.html` file runs as a live sandboxed page (offline; local files it references are embedded) and should fill 100% width, with no outer max-width, centring or side padding, and at its natural height, with no maximum height or inner vertical scrolling, because the layout already sets the width and spacing and the conversation scrolls; PDFs open in a reader and other files become download cards; a ```mermaid block draws a diagram. "
      + recipients + (visualsSkillAvailable ? " Before writing an `.html` page, load the `mono-agent-visuals` skill once: it has the page rules, the kit's classes and examples to copy." : "")
    : intro + recipients + " Files arrive as attachments after your message.";
}

interface LocalImage {
  readonly start: number;
  readonly end: number;
  readonly title: string;
  readonly path: string;
}

export function localReplyImages(text: string): LocalImage[] {
  if (!text.includes("![")) return [];
  const images: LocalImage[] = [];
  const root = fromMarkdown(text);
  function visit(node: typeof root | typeof root.children[number]): void {
    if (node.type === "link" || node.type === "linkReference") return;
    if (node.type === "image" && !/^(?:[a-zA-Z][a-zA-Z\d+.-]*:|\/\/|#|\/api\/)/u.test(node.url)) {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) {
        images.push({ start, end, title: node.alt || basename(node.url), path: node.url });
      }
    }
    if ("children" in node) node.children.forEach(visit);
  }
  visit(root);
  return images;
}

export interface PublishedImage extends LocalImage {
  readonly result: ReplyReference;
}

export interface InlineReply {
  readonly mode: Exclude<InlineReplyMode, "off">;
  readonly text: string;
  readonly references: readonly PublishedImage[];
}

const reasons: Record<ReplyReferenceFailureCode, string> = {
  not_found: "file not found",
  private: "private file",
  too_large: "file too large",
  limit: "reply limit reached",
  failed: "publication failed",
};

/** Offsets belong to the authored answer, not the surrounding host notices. */
export function rewriteInlineReply(reply: InlineReply, deliveredText: string | undefined, deliveredIds: ReadonlySet<string>) {
  const offset = deliveredText?.indexOf(reply.text) ?? -1;
  const failures: string[] = [];
  let text = deliveredText;
  for (let index = reply.references.length - 1; index >= 0; index--) {
    const { start, end, title, result } = reply.references[index]!;
    const reference: ReplyReference = result.kind === "part" && !deliveredIds.has(result.partId)
      ? { kind: "failure", code: "failed" } : result;
    if (reference.kind === "failure") {
      failures.push(`${reply.text.slice(start, end).replace(/\s+/gu, " ")} (${reasons[reference.code]})`);
    }
    if (text === undefined || offset < 0) continue;
    const replacement = reply.mode === "web"
      ? `![${title.replace(/[\\[\]|]/gu, "\\$&")}](${formatReplyReference(reference)})`
      : reference.kind === "part" ? title : `${title} (couldn't attach: ${reasons[reference.code]})`;
    text = text.slice(0, offset + start) + replacement + text.slice(offset + end);
  }
  return { text, matched: offset >= 0, failures: failures.reverse() };
}
