import type { Break, Nodes, Paragraph, Parent, Root, RootContent, Text } from "mdast";

/** A fence's first word when it reads as a language and nothing follows it. */
const LANGUAGE = /^[\w+#.-]{1,20}$/u;

const textOf = (node: Nodes): string =>
  "children" in node ? node.children.map(textOf).join("") : "value" in node ? node.value : "";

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
 * For text the owner reads before deciding to start it: what was written is
 * what is shown.
 *
 * Markdown can draw less than its source. A link definition nobody uses (the
 * `[//]: # (…)` comment), a footnote nobody cites, the words after a code
 * fence, a link without a label and a table cell beyond the header's columns
 * draw nothing, and an image is fetched the moment it appears. Each of those
 * stays on screen as its source instead. Line endings stay line endings, as
 * they were when this text was shown plain.
 *
 * A link's destination stays behind its label, as in any reply.
 */
export function remarkAsWritten() {
  return (tree: Root, file: { toString(): string }) => {
    const source = String(file);
    // A node without a position was not written; it has no source to show.
    const written = (node: Nodes) => node.position?.start.offset === undefined || node.position.end.offset === undefined
      ? "" : source.slice(node.position.start.offset, node.position.end.offset);
    const paragraph = (node: Nodes): Paragraph => ({ type: "paragraph", children: lines(written(node)) });

    rewrite(tree, node => {
      switch (node.type) {
        case "text": return node.value.includes("\n") ? lines(node.value) : undefined;
        case "image": case "imageReference": return lines(written(node));
        case "link": case "linkReference": return textOf(node).trim() ? undefined : lines(written(node));
        case "code": {
          const info = `${node.lang ?? ""}${node.meta ? ` ${node.meta}` : ""}`;
          return !info || LANGUAGE.test(info) ? undefined : [{ type: "code", value: written(node) }];
        }
        case "table": {
          const columns = node.align?.length ?? node.children[0]?.children.length ?? 0;
          return node.children.some(row => row.children.length > columns) ? [paragraph(node)] : undefined;
        }
        default: return undefined;
      }
    });

    // Only what still points at a definition keeps it out of sight.
    const used = new Set<string>();
    rewrite(tree, node => {
      if (node.type === "linkReference") used.add(`link:${node.identifier}`);
      if (node.type === "footnoteReference") used.add(`note:${node.identifier}`);
      return undefined;
    });
    rewrite(tree, node => {
      if (node.type === "definition") return used.has(`link:${node.identifier}`) ? undefined : [paragraph(node)];
      if (node.type === "footnoteDefinition") return used.has(`note:${node.identifier}`) ? undefined : [paragraph(node)];
      return undefined;
    });
  };
}
