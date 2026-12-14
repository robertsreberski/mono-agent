import { fireEvent } from "@testing-library/react";
import { findComposerInput } from "../composer-input";

export function composerEditor(element: HTMLElement) {
  const editor = findComposerInput(element.closest(".composer-root"));
  if (editor?.element !== element) throw new Error("Expected a mounted composer input");
  return editor;
}

// jsdom has no native typing. Exercise the adapter's input event (including
// synchronous draft writes and trigger updates), not just runtime.setText.
export function changeComposer(element: HTMLElement, value: string, caret = value.length) {
  const editor = composerEditor(element);
  fireEvent.change(editor.element, { target: { value, selectionStart: caret, selectionEnd: caret } });
}
