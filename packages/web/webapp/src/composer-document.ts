import { Fragment, Schema, type Node } from "prosemirror-model";
import { Plugin, TextSelection, type Selection, type Transaction } from "prosemirror-state";
import { isHistoryTransaction } from "prosemirror-history";
import type { ComposerRange } from "./composer-input";
import { afterReference, beforeReference, datedReference, findConversationReferences } from "./conversation-references";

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

export function composerContent(text: string, recognize = true, protectedAtoms?: ReadonlyMap<number, string>): Fragment {
  const nodes: Node[] = [];
  function append(value: string) {
    value.split("\n").forEach((line, index) => {
      if (index) nodes.push(composerSchema.node("hardBreak"));
      if (line) nodes.push(composerSchema.text(line));
    });
  }
  let cursor = 0;
  if (recognize) {
    const matches = new Map(findConversationReferences(text).map(({ start, raw }) => [start, raw]));
    // Markdown can stop recognizing a token when a distant delimiter is
    // edited. An existing atom survives until a transaction removes it.
    protectedAtoms?.forEach((raw, start) => matches.set(start, raw));
    for (const [start, raw] of [...matches].sort(([a], [b]) => a - b)) {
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
function project(tr: Transaction) {
  const before = tr.doc.firstChild!.content;
  const protectedAtoms = new Map<number, string>();
  let offset = 0;
  before.forEach(node => {
    if (node.type === composerSchema.nodes.conversationReference) protectedAtoms.set(offset, node.attrs.raw);
    offset += node.textContent.length;
  });
  const after = composerContent(tr.doc.textContent, true, protectedAtoms);
  const start = before.findDiffStart(after);
  if (start === null) return;
  const { a, b } = before.findDiffEnd(after)!;
  const overlap = Math.max(0, start - Math.min(a, b));
  const selection = rawSelection(tr.selection);
  tr.replaceWith(1 + start, 1 + a + overlap, after.cut(start, b + overlap));
  tr.setSelection(editorSelection(tr.doc, selection));
}

type ChangedRange = { from: number; to: number };
// StepMap coordinates are local to each step. Carry earlier edits forward
// so one transaction can touch separate chips without rewriting the gap.
function changedRanges(ranges: ChangedRange[], tr: Transaction) {
  for (const map of tr.mapping.maps) {
    ranges = ranges.map(({ from, to }) => ({ from: map.map(from, -1), to: map.map(to, 1) }));
    map.forEach((_oldFrom, _oldTo, from, to) => ranges.push({ from, to }));
  }
  return ranges;
}

function protectBoundaries(tr: Transaction, ranges: ChangedRange[]) {
  const touched = (pos: number) => ranges.some(({ from, to }) => from <= pos && pos <= to);
  const line = tr.doc.firstChild!;
  line.forEach((node, offset, index) => {
    if (node.type !== composerSchema.nodes.conversationReference) return;
    const pos = tr.mapping.map(offset + 1);
    const left = index ? line.child(index - 1) : null;
    if (touched(offset + 1) && left?.isText && beforeReference.test(left.textContent)) {
      const atCaret = tr.selection.empty && tr.selection.from === pos;
      tr.insertText(" ", pos);
      // Further typing belongs to the word, not between its separator and the chip.
      if (atCaret) tr.setSelection(TextSelection.create(tr.doc, pos));
    }
    const end = tr.mapping.map(offset + 2);
    const right = line.maybeChild(index + 1);
    if (!right) return;
    const suffix = right.textContent;
    const raw: string = node.attrs.raw;
    const dated = datedReference(raw, suffix);
    if (dated) {
      const length = dated.length - raw.length + (suffix.startsWith(" ") ? 1 : 0);
      if (touched(offset + 2 + length) && tr.selection.empty && tr.selection.from === end + length) {
        tr.replaceWith(end - 1, end + length, composerSchema.node("conversationReference", { raw: dated }));
        return;
      }
    }
    if (touched(offset + 2) && afterReference.test(suffix)) tr.insertText(" ", end);
  });
}

// Appended steps share the originating edit's undo unit, including redo. A
// postponed projection is requested by an empty transaction on that same doc.
export const projectReferences = (defer: (text: string) => boolean | "composing") => new Plugin<ChangedRange[]>({
  // While composing, postpone the boundary edits as well as projection.
  state: {
    init: () => [],
    apply: (tr, ranges) => tr.getMeta("composition") ? changedRanges(ranges, tr) : [],
  },
  appendTransaction(transactions, previous, state) {
    const requested = transactions.some(tr => tr.getMeta("projectReferences"));
    if (!requested && !transactions.some(tr => tr.docChanged)) return;
    const text = state.doc.textContent;
    if (!text.includes("web:")) return;
    const history = transactions.some(isHistoryTransaction);
    const delay = !requested && !history && defer(text);
    if (delay === "composing") return;
    const tr = state.tr;
    const editing = !history && !transactions.some(step => step.getMeta("addToHistory") === false);
    if (editing) protectBoundaries(tr, transactions.reduce(changedRanges, this.getState(previous) ?? []));
    if (!delay) project(tr);
    // Only a newly completed chip gets a trailing space. Loading a draft,
    // deleting the space or undoing an edit must preserve the exact text.
    if (editing && tr.selection.empty && tr.selection.from === tr.doc.content.size - 1
      && tr.selection.$from.nodeBefore?.type === composerSchema.nodes.conversationReference
      && state.selection.$from.nodeBefore?.type !== composerSchema.nodes.conversationReference) {
      tr.insertText(" ");
    }
    return tr.docChanged ? tr : undefined;
  },
});
