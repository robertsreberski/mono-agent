import type { Image, Nodes, Paragraph, Parent, Root, Text } from "mdast";
import { parseReplyReference, REPLY_REFERENCE_SCHEME } from "@mono-agent/contracts/reply-references";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { referenceKind } from "../../src/reply-reference-text.js";

/**
 * In-place reply files: `![Title](reply-part:<id>)` in an answer.
 *
 * Only syntax is decided here; what an id names is this message's business and
 * is looked up when it renders. A paragraph holding nothing but references
 * becomes one block, so pictures, cards and notes can sit where the agent put
 * them without nesting a block inside `<p>`. A reference anywhere else becomes
 * a compact chip built from phrasing elements, valid inside a sentence, a list
 * item, a quote or a table cell. Inside a link a reference is only its title.
 *
 * Ids travel as element properties, never as a URL: nothing here is fetched,
 * and react-markdown's URL filter never sees an unknown scheme.
 */

/** One reference, as written: the destination and the title. */
export interface InlineReference {
  readonly destination: string;
  readonly title: string;
}

/** hast property carrying a block's references, JSON-encoded. */
export const REPLY_BLOCK_PROPERTY = "dataReplyBlock";
/** hast properties carrying a chip's destination and title. */
export const REPLY_CHIP_PROPERTY = "dataReplyReference";
export const REPLY_CHIP_TITLE_PROPERTY = "dataReplyTitle";

/** A `reply-part:` destination or a local path; see {@link referenceKind}. */
const isReference = (node: Nodes): node is Image => node.type === "image" && referenceKind(node.url) !== undefined;

const isBlank = (node: Nodes): boolean =>
  node.type === "break" || (node.type === "text" && node.value.trim().length === 0);

const reference = (image: Image): InlineReference => ({ destination: image.url.trim(), title: image.alt ?? "" });

type Placement = "block" | "chip" | "link";

/**
 * The one rule for where a reference is drawn, shared by the renderer and by
 * the transcript's count of placed files: a paragraph of nothing but
 * references is a `block`, a reference inside a link is only its title
 * (`link`), and any other is a `chip`. `place` may return a replacement node.
 */
function placeReferences(
  parent: Parent,
  inLink: boolean,
  place: (node: Paragraph | Image, placement: Placement) => Nodes | undefined,
): void {
  parent.children = parent.children.map((node) => {
    if (inLink && isReference(node)) return place(node, "link") ?? node;
    if (!inLink && node.type === "paragraph" && node.children.some(isReference)
      && node.children.every((child) => isReference(child) || isBlank(child))) {
      return place(node, "block") ?? node;
    }
    if (isReference(node)) return place(node, "chip") ?? node;
    if ("children" in node) placeReferences(node, inLink || node.type === "link" || node.type === "linkReference", place);
    return node;
  }) as Parent["children"];
}

function chip(image: Image): Text {
  const { destination, title } = reference(image);
  return {
    type: "text",
    value: title,
    data: {
      hName: "span",
      hProperties: { [REPLY_CHIP_PROPERTY]: destination, [REPLY_CHIP_TITLE_PROPERTY]: title },
    },
  };
}

function block(paragraph: Paragraph): Paragraph {
  const references = paragraph.children.filter(isReference).map(reference);
  return {
    type: "paragraph",
    // The titles stay as text, for anything that reads the tree as words.
    children: references.map(({ title }) => ({ type: "text", value: title })),
    data: { hName: "div", hProperties: { [REPLY_BLOCK_PROPERTY]: JSON.stringify(references) } },
  };
}

export function remarkReplyReferences() {
  return (tree: Root) => placeReferences(tree, false, (node, placement) =>
    placement === "block" ? block(node as Paragraph)
      : placement === "chip" ? chip(node as Image)
        // A control cannot sit inside a link: the title alone stays.
        : { type: "text", value: (node as Image).alt ?? "" } satisfies Text);
}

const markdown = unified().use(remarkParse).use(remarkGfm);

/**
 * The part ids these texts draw in place, by the same parse and the same
 * placement rule as the renderer, so a file is never both drawn in the answer
 * and listed below it, nor neither. A reference in a link, in code or escaped
 * draws nothing, and its file stays below the answer.
 */
export function placedReplyPartIds(texts: readonly string[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const text of texts) {
    if (!text.includes(REPLY_REFERENCE_SCHEME)) continue;
    placeReferences(markdown.parse(text), false, (node, placement) => {
      if (placement === "link") return undefined;
      for (const image of node.type === "paragraph" ? node.children.filter(isReference) : [node as Image]) {
        const parsed = parseReplyReference(image.url.trim());
        if (parsed?.kind === "part") ids.add(parsed.partId);
      }
      return undefined;
    });
  }
  return ids;
}

/**
 * An answer's text with each `reply-part:` reference written as its title,
 * which is what the reader sees in its place. Everything else -- other
 * images, and Markdown shown as code -- stays exactly as written.
 */
export function withReplyTitles(text: string): string {
  if (!text.includes(REPLY_REFERENCE_SCHEME)) return text;
  const found: Image[] = [];
  const visit = (node: Nodes) => {
    if (node.type === "image" && referenceKind(node.url) === "reply") found.push(node);
    if ("children" in node) node.children.forEach(visit);
  };
  visit(markdown.parse(text));
  // The parser counts offsets after one leading byte-order mark.
  const shift = text.startsWith("\uFEFF") ? 1 : 0;
  let result = text;
  for (const image of found.reverse()) {
    const start = image.position?.start.offset;
    const end = image.position?.end.offset;
    if (start === undefined || end === undefined) continue;
    result = `${result.slice(0, start + shift)}${image.alt ?? ""}${result.slice(end + shift)}`;
  }
  return result;
}

/** Parse a block's references back from its element property. */
export function blockReferences(raw: unknown): readonly InlineReference[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is InlineReference =>
        typeof item?.destination === "string" && typeof item?.title === "string")
      : [];
  } catch {
    return [];
  }
}
