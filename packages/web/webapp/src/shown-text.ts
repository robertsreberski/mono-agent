import type { Nodes, Root } from "mdast";
import { createContext } from "react";

/**
 * Whether the text on screen is the whole text.
 *
 * A finished answer keeps typing its last words for a moment, and Markdown is
 * rendered a step behind that. A block that only makes sense complete, such as
 * a diagram, compares the length of the text it was parsed from with the
 * length of the whole text, and waits until they match.
 */

/** hast property carrying the length of the text a mermaid block was parsed from. */
export const SHOWN_LENGTH_PROPERTY = "dataShownLength";

/** The length of the whole text being shown; undefined outside {@link MessageMarkdown}. */
export const WholeTextLength = createContext<number | undefined>(undefined);

/** Marks each mermaid block with the length of the text it was parsed from. */
export function remarkShownLength() {
  return (tree: Root, file: { readonly value: unknown }) => {
    const length = String(file.value).length;
    const mark = (node: Nodes) => {
      if (node.type === "code" && node.lang === "mermaid") {
        node.data = { ...node.data, hProperties: { ...node.data?.hProperties, [SHOWN_LENGTH_PROPERTY]: length } };
      } else if ("children" in node) node.children.forEach(mark);
    };
    mark(tree);
  };
}
