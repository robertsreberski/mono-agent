import { act, fireEvent } from "@testing-library/react";
import { findComposerInput } from "../composer-input";

export function composerEditor(element: HTMLElement) {
  const editor = findComposerInput(element.closest(".composer-root"));
  if (editor?.element !== element) throw new Error("Expected a mounted composer input");
  return editor;
}

export function composerValue(element: HTMLElement) {
  return element instanceof HTMLTextAreaElement ? element.value : composerEditor(element).text;
}

// jsdom has no native typing. Exercise each adapter's local edit path, not
// just runtime.setText (which would bypass synchronous writes and triggers).
export function changeComposer(element: HTMLElement, value: string, caret = value.length) {
  const editor = composerEditor(element);
  if (element instanceof HTMLTextAreaElement) {
    fireEvent.change(element, { target: { value, selectionStart: caret, selectionEnd: caret } });
    return;
  }
  act(() => {
    editor.replaceRange({ start: 0, end: editor.text.length }, value);
    editor.setSelection({ start: caret, end: caret });
  });
}
