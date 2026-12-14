import { Fragment, Schema, type Node } from "prosemirror-model";
import { Plugin, TextSelection, type Selection, type Transaction } from "prosemirror-state";
import { isHistoryTransaction } from "prosemirror-history";
import type { ComposerRange } from "./composer-input";
import { findConversationReferences } from "./conversation-references";

// A projection only: neither the document nor a resolved title goes to storage.
// Allow the rollback build to tree-shake the entire editor dependency graph.
export const composerSchema = /* @__PURE__ */ new Schema({
  nodes: {
    doc: { content: "line" },
    line: { content: "inline*", marks: "", whitespace: "pre", toDOM: () => ["div", 0], parseDOM: [{ tag: "div" }] },
    text: { group: "inline" },
    hardBreak: {
      inline: true, group: "inline", selectable: false,
      toDOM: () => ["br"], parseDOM: [{ tag: "br" }], leafText: () => "\n",
    },
    conversationReference: {
      inline: true, group: "inline", atom: true, attrs: { raw: {} },
      leafText: node => node.attrs.raw,
      toDOM: node => ["span", node.attrs.raw],
    },
  },
});

export function composerContent(text: string, recognize = true): Fragment {
  const nodes: Node[] = [];
  function append(value: string) {
    value.split("\n").forEach((line, index) => {
      if (index) nodes.push(composerSchema.node("hardBreak"));
      if (line) nodes.push(composerSchema.text(line));
    });
  }
  let cursor = 0;
  if (recognize) {
    for (const { start, raw } of findConversationReferences(text)) {
      append(text.slice(cursor, start));
      nodes.push(composerSchema.node("conversationReference", { raw }));
      cursor = start + raw.length;
    }
  }
  append(text.slice(cursor));
  return Fragment.from(nodes);
}

export function composerDocument(text: string, recognize = true) {
  return composerSchema.node("doc", null, composerSchema.node("line", null, composerContent(text, recognize)));
}

// PM positions start one unit inside the sole block. Text (including surrogate
// pairs) counts UTF-16 units on both sides. A reference occupies one PM unit.
export function rawOffset(doc: Node, pos: number) {
  return doc.textBetween(0, pos).length;
}

export function editorPosition(doc: Node, offset: number, bias: -1 | 1 = 1) {
  let remaining = Math.max(0, offset);
  let pos = 1;
  doc.firstChild!.forEach(node => {
    if (!remaining) return;
    const length = node.textContent.length;
    if (remaining >= length) {
      remaining -= length;
      pos += node.nodeSize;
    } else {
      pos += node.isText ? remaining : bias === 1 ? 1 : 0;
      remaining = 0;
    }
  });
  return pos;
}

export function rawSelection({ $from, $to, anchor, head }: Selection): ComposerRange {
  const start = rawOffset($from.doc, $from.pos);
  return {
    start, end: anchor === head ? start : rawOffset($to.doc, $to.pos),
    direction: anchor > head ? "backward" : anchor < head ? "forward" : "none",
  };
}

export function editorSelection(doc: Node, range: ComposerRange) {
  const start = editorPosition(doc, range.start, range.start === range.end ? 1 : -1);
  const end = editorPosition(doc, range.end);
  return range.direction === "backward"
    ? TextSelection.create(doc, end, start)
    : TextSelection.create(doc, start, end);
}

// A boundary edit can invalidate a distant match (e.g. closing a code fence).
// Compare the entire plain projection, but replace only the changed span and
// map the selection through raw offsets, not through the new labels.
function project(tr: Transaction, text: string) {
  const before = tr.doc.firstChild!.content;
  const after = composerContent(text);
  const start = before.findDiffStart(after);
  if (start === null) return;
  const { a, b } = before.findDiffEnd(after)!;
  const overlap = Math.max(0, start - Math.min(a, b));
  const selection = rawSelection(tr.selection);
  tr.replaceWith(1 + start, 1 + a + overlap, after.cut(start, b + overlap));
  return tr.setSelection(editorSelection(tr.doc, selection));
}

// Appended steps share the originating edit's undo unit, including redo. A
// postponed projection is requested by an empty transaction on that same doc.
export const projectReferences = (defer: (text: string) => boolean) => new Plugin({
  appendTransaction(transactions, _previous, state) {
    const requested = transactions.some(tr => tr.getMeta("projectReferences"));
    if (!requested && !transactions.some(tr => tr.docChanged)) return;
    const text = state.doc.textContent;
    if (!text.includes("web:")) return;
    if (!requested && !transactions.some(isHistoryTransaction) && defer(text)) return;
    return project(state.tr, text);
  },
});
