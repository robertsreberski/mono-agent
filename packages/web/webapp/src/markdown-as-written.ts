import type { Break, Nodes, Paragraph, Parent, Root, RootContent, Text } from "mdast";

/** A table may promise more cells than its source has characters for. */
const MAX_TABLE_CELLS = 2000;

/** Classes of the two quiet labels this adds; styled beside `.markdown`. */
export const WRITTEN_TITLE_CLASS = "as-written-title";
export const WRITTEN_INFO_CLASS = "as-written-info";

const textOf = (node: Nodes): string =>
  "children" in node ? node.children.map(textOf).join("") : "value" in node ? node.value : "";

/**
 * Whether any of this draws ink. Spaces, controls and marks alone do not, nor
 * do the characters Unicode asks renderers to ignore (zero-width space and
 * joiners, soft hyphen, Hangul fillers) or the blank Braille pattern.
 */
const visible = (text: string) =>
  /[\p{L}\p{N}\p{P}\p{S}]/u.test(text.replace(/[\p{Default_Ignorable_Code_Point}\u2800]/gu, ""));

/** Text with its line endings kept: Markdown would fold them into spaces. */
function lines(value: string): Array<Text | Break> {
  return value.split("\n").flatMap((line, index): Array<Text | Break> => [
    ...(index ? [{ type: "break" } as const] : []),
    ...(line ? [{ type: "text", value: line } as const] : []),
  ]);
}

function rewrite(parent: Parent, each: (node: RootContent) => readonly Nodes[] | undefined) {
  parent.children = parent.children.flatMap(node => {
    if ("children" in node) rewrite(node, each);
    return each(node) ?? [node];
  }) as Parent["children"];
}

/**
 * For text the owner reads before deciding to start it: every word that was
 * written is on screen.
 *
 * Markdown draws less than its source, so only Markdown that shows its own
 * words is drawn here. The rest stays as the text that was written:
 *
 * - Anything that points elsewhere: reference-style links, footnotes, their
 *   definitions (used, unused, duplicated, or the `[//]: # (…)` comment) and
 *   images, which would also be fetched on sight. Nothing is resolved, so no
 *   definition can be dropped or shadowed.
 * - A link whose label shows nothing, and a table with cells beyond its header's
 *   columns or with more cells to draw than {@link MAX_TABLE_CELLS}.
 *
 * Two things Markdown keeps but does not show get a quiet label instead of a
 * tooltip or nothing: a link's title, after the link, and everything written
 * after a code fence, above the block. Line endings stay line endings.
 *
 * What is left behind a label is a link's destination, as in any reply. The
 * exact source is one control away wherever this is used for a decision.
 */
export function remarkAsWritten() {
  return (tree: Root, file: { toString(): string }) => {
    // The parser drops one leading byte-order mark before it counts offsets.
    const source = String(file).replace(/^\uFEFF/u, "");
    // A node without a position was not written; it has no source to show.
    const written = (node: Nodes) => node.position?.start.offset === undefined || node.position.end.offset === undefined
      ? "" : source.slice(node.position.start.offset, node.position.end.offset);
    const paragraph = (node: Nodes): Paragraph => ({ type: "paragraph", children: lines(written(node)) });

    rewrite(tree, node => {
      switch (node.type) {
        case "text": return node.value.includes("\n") ? lines(node.value) : undefined;
        case "image": case "imageReference": case "linkReference": case "footnoteReference": return lines(written(node));
        case "definition": case "footnoteDefinition": return [paragraph(node)];
        case "link": {
          if (!visible(textOf(node))) return lines(written(node));
          const { title } = node;
          if (!title) return undefined;
          // Shown, so not also a tooltip.
          node.title = null;
          return [node, { type: "text", value: " " }, { type: "text", value: `(${title})`,
            data: { hName: "span", hProperties: { className: [WRITTEN_TITLE_CLASS] } } }];
        }
        case "code": {
          const info = [node.lang, node.meta].filter(Boolean).join(" ");
          // Shown above the block, so the block itself names no language and a
          // ```mermaid block stays the code that was written, never a drawing.
          node.lang = null;
          node.meta = null;
          return info ? [{ type: "paragraph", children: [{ type: "text", value: info }],
            data: { hName: "div", hProperties: { className: [WRITTEN_INFO_CLASS] } } }, node] : undefined;
        }
        case "table": {
          const columns = node.align?.length ?? node.children[0]?.children.length ?? 0;
          return columns * node.children.length > MAX_TABLE_CELLS || node.children.some(row => row.children.length > columns)
            ? [paragraph(node)] : undefined;
        }
        default: return undefined;
      }
    });
  };
}
