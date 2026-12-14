import { closeHistory, redo, undo } from "prosemirror-history";
import { keymap } from "prosemirror-keymap";
import { TextSelection, type Command } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { composerContent, composerSchema, editorSelection, rawOffset } from "./composer-document";
import type { ComposerRange } from "./composer-input";

const insertLineBreak: Command = (state, dispatch) => {
  dispatch?.(state.tr.replaceSelectionWith(composerSchema.node("hardBreak")).scrollIntoView());
  return true;
};

export function composerKeys() {
  return keymap({
    "Ctrl-z": undo, "Shift-Ctrl-z": redo, "Ctrl-y": redo,
    "Meta-z": undo, "Shift-Meta-z": redo,
    "Mod-a": (state, dispatch) => {
      dispatch?.(state.tr.setSelection(TextSelection.create(state.doc, 1, state.doc.content.size - 1)));
      return true;
    },
    Enter: insertLineBreak, "Shift-Enter": insertLineBreak,
  });
}

export function replaceText(view: EditorView, text: string, range?: ComposerRange) {
  const { state } = view;
  const { from, to } = range ? editorSelection(state.doc, range) : state.selection;
  const content = composerContent(text.replace(/\r\n?/gu, "\n"), false);
  const tr = closeHistory(state.tr).replaceWith(from, to, content);
  view.dispatch(tr.setSelection(TextSelection.create(tr.doc, from + content.size)).scrollIntoView());
}

export function adjacentReference(view: EditorView, key: string, shiftKey = false) {
  const { state } = view;
  const { selection } = state;
  const deleting = key === "Backspace" || key === "Delete";
  if (!deleting && key !== "ArrowLeft" && key !== "ArrowRight") return false;
  if (deleting && !selection.empty) {
    view.dispatch(closeHistory(state.tr).deleteSelection().scrollIntoView());
    return true;
  }
  const left = key === "ArrowLeft" || key === "Backspace";
  if (!selection.empty && !shiftKey) {
    if (selection.to - selection.from !== 1 || selection.$from.nodeAfter?.type !== composerSchema.nodes.conversationReference) return false;
    view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, left ? selection.from : selection.to)).scrollIntoView());
    return true;
  }
  const node = left ? selection.$head.nodeBefore : selection.$head.nodeAfter;
  if (node?.type !== composerSchema.nodes.conversationReference) return false;
  const pos = selection.head + (left ? -1 : 1);
  const tr = deleting
    ? closeHistory(state.tr).delete(Math.min(pos, selection.head), Math.max(pos, selection.head))
    : state.tr.setSelection(TextSelection.create(state.doc, shiftKey ? selection.anchor : pos, pos));
  view.dispatch(tr.scrollIntoView());
  return true;
}

export function copySelection(view: EditorView, event: ClipboardEvent) {
  event.preventDefault();
  const { state } = view;
  const { from, to } = state.selection;
  if (!event.clipboardData || from === to) return true;
  try {
    event.clipboardData.setData("text/plain", state.doc.textBetween(from, to));
    if (!event.clipboardData.types.includes("text/plain")) return true;
  } catch {
    // Never delete a selection when the clipboard is unavailable or refused.
    return true;
  }
  if (event.type === "cut" && view.editable) view.dispatch(closeHistory(state.tr).deleteSelection());
  return true;
}

export function beforeInput(view: EditorView, event: InputEvent) {
  if (event.isComposing || view.composing || !view.editable) return false;
  const type = event.inputType;
  if (type === "deleteContentBackward" || type === "deleteContentForward") {
    if (!adjacentReference(view, type === "deleteContentBackward" ? "Backspace" : "Delete")) return false;
    event.preventDefault();
    return true;
  }
  // Dictation and automation can deliver several lines in one insertion.
  // Native contenteditable would create sibling blocks, invalid in this schema.
  if ((type === "insertText" || type === "insertReplacementText") && event.data?.includes("\n")) {
    const [range] = event.getTargetRanges();
    replaceText(view, event.data, range ? {
      start: rawOffset(view.state.doc, view.posAtDOM(range.startContainer, range.startOffset)),
      end: rawOffset(view.state.doc, view.posAtDOM(range.endContainer, range.endOffset)),
    } : undefined);
  } else if (type === "insertParagraph" || type === "insertLineBreak") insertLineBreak(view.state, view.dispatch);
  else if (type === "historyUndo") undo(view.state, view.dispatch);
  else if (type === "historyRedo") redo(view.state, view.dispatch);
  else if (!type.startsWith("format")) return false;
  event.preventDefault();
  return true;
}
