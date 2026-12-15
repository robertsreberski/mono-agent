import { act } from "@testing-library/react";
import { findComposerInput } from "../composer-input";

export function composerEditor(element: HTMLElement) {
  const editor = findComposerInput(element.closest(".composer-root"));
  if (editor?.element !== element) throw new Error("Expected a mounted composer input");
  return editor;
}

export function composerValue(element: HTMLElement) {
  return composerEditor(element).text;
}

// jsdom has no native typing. Exercise the editor's local edit path, not
// just runtime.setText (which would bypass synchronous writes and triggers).
export function changeComposer(element: HTMLElement, value: string, caret = value.length) {
  const editor = composerEditor(element);
  act(() => {
    editor.replaceRange({ start: 0, end: editor.text.length }, value);
    editor.setSelection({ start: caret, end: caret });
  });
}
