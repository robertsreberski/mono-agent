import type { Image, Nodes, Paragraph, Parent, Root, Text } from "mdast";
import { REPLY_REFERENCE_SCHEME } from "@mono-agent/contracts/reply-references";

/**
 * In-place reply files: `![Title](reply-part:<id>)` in an answer.
 *
 * Only syntax is decided here; what an id names is this message's business and
 * is looked up when it renders. A paragraph holding nothing but references
 * becomes one block, so pictures, cards and notes can sit where the agent put
 * them without nesting a block inside `<p>`. A reference anywhere else becomes
 * a compact chip built from phrasing elements, valid inside a sentence, a list
 * item, a quote or a table cell.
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

/**
 * Which inline images are references. A `reply-part:` destination names a
 * part of this message. A local-looking path -- no scheme, not `//`, `#` or
 * under `/api/` -- is a file the agent wrote and the host has not published:
 * shown as its title (pulsing while the answer runs), never fetched. Anything
 * else is an ordinary image and is left alone.
 */
export function referenceKind(destination: string): "reply" | "local" | undefined {
  const url = destination.trim();
  if (url.startsWith(REPLY_REFERENCE_SCHEME)) return "reply";
  if (url.length === 0 || /^[a-z][a-z\d+.-]*:/iu.test(url)) return undefined;
  if (url.startsWith("//") || url.startsWith("#") || url.startsWith("/api/")) return undefined;
  return "local";
}

const isReference = (node: Nodes): node is Image => node.type === "image" && referenceKind(node.url) !== undefined;

const isBlank = (node: Nodes): boolean =>
  node.type === "break" || (node.type === "text" && node.value.trim().length === 0);

const reference = (image: Image): InlineReference => ({ destination: image.url.trim(), title: image.alt ?? "" });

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

function visit(parent: Parent, inLink: boolean): void {
  parent.children = parent.children.map((node) => {
    if (inLink && isReference(node)) {
      // A control cannot sit inside a link: the title alone stays.
      return { type: "text", value: node.alt ?? "" } satisfies Text;
    }
    if (!inLink && node.type === "paragraph" && node.children.some(isReference)
      && node.children.every((child) => isReference(child) || isBlank(child))) {
      return block(node);
    }
    if (isReference(node)) return chip(node);
    if ("children" in node) visit(node, inLink || node.type === "link" || node.type === "linkReference");
    return node;
  }) as Parent["children"];
}

export function remarkReplyReferences() {
  return (tree: Root) => visit(tree, false);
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
