import type { InlineCode, Root, RootContent, Text } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

// The two boundaries deliberately differ: a preceding hyphen and a
// following @ are both legal. The editor uses the same tests as Markdown.
export const beforeReference = /[\p{L}\p{N}_/@#]$/u;
const trailing = /[\p{L}\p{N}_/#-]/u;
export const afterReference = new RegExp(`^${trailing.source}`, "u");
const reference = new RegExp(String.raw`web:[\da-fA-F]{8}(?:-[\da-fA-F]{4}){3}-[\da-fA-F]{12}(?:#\d{4}-\d{2}-\d{2})?(?!${trailing.source})`, "gu");
export function isConversationId(id: string) {
  const raw = `web:${id}`;
  return id.length === 36 && raw.matchAll(reference).next().value?.[0] === raw;
}
/** A completed suffix can follow a chip directly or its single auto-space. */
export function datedReference(raw: string, after: string) {
  if (raw.includes("#") || !/^ ?#/u.test(after)) return;
  const match = (raw + after.replace(/^ /u, "")).matchAll(reference).next().value;
  if (match?.index === 0 && match[0].includes("#")) return match[0];
}
const markdown = unified().use(remarkParse).use(remarkGfm);

export interface ConversationReference {
  readonly raw: string;
  readonly start: number;
}

// Both surfaces use the same Markdown boundaries. In particular, GFM has
// already identified bare URLs, and block code is not a text node. Don't
// descend into links (including links whose label is itself inline code).
function visitReferences(
  children: RootContent[],
  visit: (node: Text | InlineCode, matches: RegExpExecArray[]) => Text[] | void,
  source?: string,
) {
  for (let i = 0; i < children.length; i++) {
    const node = children[i]!;
    if (node.type === "link" || node.type === "linkReference") continue;
    if ("children" in node) visitReferences(node.children, visit, source);
    if (node.type !== "text" && node.type !== "inlineCode") continue;
    if (!node.value.includes("web:")) continue;
    // The draft needs literal source offsets, not positions in decoded text
    // (e.g. after &amp; or a Markdown escape). Code delimiters aren't matches.
    const text = source === undefined ? node.value
      : source.slice(node.position?.start.offset, node.position?.end.offset);
    // Check the leading boundary without lookbehind (older mobile WebKit).
    const matches = [...text.matchAll(reference)].filter(({ index }) =>
      index === 0 || !beforeReference.test(text.slice(Math.max(index - 2, 0), index)));
    if (!matches.length || (node.type === "inlineCode" && matches[0]![0] !== node.value)) continue;
    const replacement = visit(node, matches);
    if (replacement) {
      children.splice(i, 1, ...replacement);
      i += replacement.length - 1;
    }
  }
}

/** Raw offsets for the plain composer draft, including Markdown punctuation and escapes. */
export function findConversationReferences(source: string): ConversationReference[] {
  if (source.length < 40 || !source.includes("web:")) return [];
  const references: ConversationReference[] = [];
  visitReferences(markdown.parse(source).children, (node, matches) => {
    const offset = node.position?.start.offset ?? 0;
    for (const match of matches) references.push({ raw: match[0], start: offset + match.index });
  }, source);
  return references;
}

/** Reuse the transcript's parse; never turn untrusted text into HTML or a URL. */
export function remarkConversationReferences() {
  return (tree: Root) => {
    visitReferences(tree.children, (node, matches) => {
      const parts: Text[] = [];
      let from = 0;
      for (const match of matches) {
        if (match.index > from) parts.push({ type: "text", value: node.value.slice(from, match.index) });
        parts.push({ type: "text", value: match[0], data: {
          hName: "span", hProperties: { dataConversationReference: match[0] },
        } });
        from = match.index + match[0].length;
      }
      if (from < node.value.length) parts.push({ type: "text", value: node.value.slice(from) });
      return parts;
    });
  };
}

/** Suppress composer triggers in links and code, including an unfinished span. */
export function inMarkdownLiteral(source: string, offset: number): boolean {
  if (!/[`~[<>]|^ {4}/mu.test(source)) return false;
  const contains = (nodes: RootContent[]): boolean => nodes.some(node => {
    if (!node.position || offset < node.position.start.offset! || offset >= node.position.end.offset!) return false;
    return node.type === "inlineCode" || node.type === "code" || node.type === "link" || node.type === "linkReference"
      || node.type === "html" || ("children" in node && contains(node.children));
  });
  if (contains(markdown.parse(source).children)) return true;
  const line = source.slice(0, offset).split("\n").at(-1)!;
  return (line.replace(/\\`/gu, "").match(/`+/gu)?.length ?? 0) % 2 === 1;
}
