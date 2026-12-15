/** Ordered UTF-16 offsets into the plain draft, never positions in rendered labels. */
export interface ComposerRange {
  readonly start: number;
  readonly end: number;
  readonly direction?: "forward" | "backward" | "none";
}

/**
 * Where a draft change came from. Only `typed` arms a slash command, and only
 * `paste` may extend one that is already armed. Undo, redo, restoring a draft
 * and other programmatic replacement are never either.
 */
export type ComposerEditOrigin = "typed" | "programmatic"
  /** The editor's own range the clipboard text replaced, read before the edit. */
  | { readonly paste: ComposerRange };

export interface ComposerInputHandle {
  /** Focus target for dialog return and containment checks. */
  readonly element: HTMLElement;
  readonly editable: boolean;
  readonly text: string;
  readonly composing?: boolean;
  clearHistory?(): void;
  focus(options?: FocusOptions): void;
  getSelection(): ComposerRange;
  setSelection(range: ComposerRange): void;
  setText(text: string): void;
  replaceRange(range: ComposerRange, replacement: string): string;
  /** Restore after the controlled edit commits. Never defer gesture-bound focus. */
  restoreSelection(range: ComposerRange, options?: {
    readonly ifFocusedWithText?: string;
    readonly onRestore?: () => void;
  }): void;
}

// Transcript actions scope their lookup to the originating thread. App shortcuts
// use the document. Neither should retain a handle across a composer remount.
const inputs = new WeakMap<Element, ComposerInputHandle>();

export function registerComposerInput(input: ComposerInputHandle) {
  inputs.set(input.element, input);
  return () => { inputs.delete(input.element); };
}

export function findComposerInput(root: ParentNode | null = document) {
  const element = root?.querySelector("#composer-input");
  return element ? inputs.get(element) : undefined;
}
