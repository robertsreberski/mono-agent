import {
  unstable_useComposerInput,
  unstable_useTriggerPopoverAriaProps,
  unstable_useTriggerPopoverRootContext,
  useAui,
} from "@assistant-ui/react";
import { history } from "prosemirror-history";
import { EditorState, TextSelection } from "prosemirror-state";
import { Decoration, DecorationSet, EditorView } from "prosemirror-view";
import { useLayoutEffect, useRef, useState } from "react";
import { composerDocument, composerSchema, editorSelection, projectReferences, rawSelection } from "../composer-document";
import { adjacentReference, beforeInput, composerKeys, copySelection, replaceText } from "../composer-editing";
import { registerComposerInput, type ComposerInputHandle } from "../composer-input";
import type { ComposerInputProps } from "./ComposerInput";

type Bridge = ComposerInputProps & {
  readonly disabled: boolean;
  readonly triggers: ReturnType<typeof unstable_useTriggerPopoverRootContext>;
  readonly attach: (file: File) => void;
  readonly selected: (raw: string | null) => void;
};

const referenceId = (raw: string) => raw.slice(4).split("#")[0]!.toLowerCase();

function mountEditor(element: HTMLElement, current: () => Bridge) {
  const { inputRef } = current();
  const labels = new Map<HTMLElement, string>();
  function labelChip(chip: HTMLElement, raw: string) {
    const id = referenceId(raw);
    const thread = current().resolveThreadReference?.(id);
    const title = thread?.title || `Conversation ${id.slice(0, 8)}`;
    if (chip.textContent !== title) chip.textContent = title;
    chip.classList.toggle("is-resolved", !!thread);
  }
  function refreshLabels() {
    if (!view.composing) labels.forEach((raw, chip) => labelChip(chip, raw));
  }

  // PM infers compositionend on keydown if the IME leaves isComposing
  // unset. Keep confirming Enter with the IME, before PM can flush its DOM
  // or submit a partially composed draft. Do not cancel native confirmation.
  const confirmComposition = (event: KeyboardEvent) => {
    if (event.key === "Enter" && view.composing) event.stopPropagation();
  };
  // Only edits enqueue work. A newer transaction cancels an older revision;
  // unrelated React updates never reparse Markdown or recreate editor state.
  const longDraft = (text: string) => text.length >= 4096 && text.includes("web:");
  let pending: number | undefined;
  function scheduleProjection(delay = 0, restoring = false) {
    window.clearTimeout(pending);
    pending = window.setTimeout(() => {
      if (view.isDestroyed || view.composing) return;
      const tr = view.state.tr.setMeta("projectReferences", true);
      if (restoring) tr.setMeta("addToHistory", false);
      view.dispatch(tr);
      refreshLabels();
    }, delay);
  }
  const plugins = [history(), composerKeys(), projectReferences(text => {
    if (view.composing) return true;
    if (!longDraft(text)) return false;
    scheduleProjection(50);
    return true;
  })];
  function stateFor(text: string) {
    const defer = longDraft(text);
    if (defer) scheduleProjection(0, true);
    const doc = composerDocument(text, !defer);
    return EditorState.create({ doc, plugins, selection: TextSelection.atEnd(doc) });
  }

  const view: EditorView = new EditorView({ mount: element }, {
    state: stateFor(current().value),
    editable: () => !current().disabled,
    decorations({ doc, selection: { from, to, $from } }) {
      if (to !== from + 1 || $from.nodeAfter?.type !== composerSchema.nodes.conversationReference) return null;
      return DecorationSet.create(doc, [Decoration.node(from, to, { class: "is-selected" })]);
    },
    nodeViews: {
      conversationReference(node, owner, getPos) {
        const raw: string = node.attrs.raw;
        const dom = document.createElement("span");
        dom.className = "composer-reference";
        dom.setAttribute("role", "note");
        dom.setAttribute("aria-description", raw);
        dom.title = raw;
        dom.contentEditable = "false";
        labels.set(dom, raw);
        labelChip(dom, raw);
        dom.onclick = () => {
          const pos = getPos();
          if (pos === undefined || !owner.editable) return;
          owner.focus();
          owner.dispatch(owner.state.tr.setSelection(TextSelection.create(owner.state.doc, pos, pos + 1)));
        };
        return { dom, destroy: () => { labels.delete(dom); } };
      },
    },
    handleDOMEvents: {
      copy: copySelection,
      cut: copySelection,
      beforeinput: beforeInput,
      compositionend() {
        // Let PM's own handler finish reading the final composing DOM first.
        scheduleProjection();
        return false;
      },
      keydown: (editor, event) => editor.composing || event.isComposing || event.keyCode === 229,
      paste(editor, event) {
        event.preventDefault();
        const data = event.clipboardData;
        if (!data || !editor.editable) return true;
        const files = Array.from(data.files);
        if (files.length && current().canUpload) {
          files.forEach(current().attach);
        } else {
          const text = data.getData("text/plain");
          if (text) replaceText(editor, text);
        }
        return true;
      },
      // The surrounding attachment dropzone handles files during capture.
      // Text is handled at the row even when capture prevents native insertion.
      drop(_editor, event) { event.preventDefault(); return true; },
    },
    handleKeyDown(editor, event) {
      for (const { resource } of current().triggers.getTriggers().values()) {
        if (resource.handleKeyDown(event)) {
          event.stopPropagation();
          return true;
        }
      }
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        element.closest("form")?.requestSubmit();
        return true;
      }
      if (event.key === "Escape" && !editor.state.selection.empty) {
        const { state } = editor;
        editor.dispatch(state.tr.setSelection(TextSelection.create(state.doc, state.selection.to)));
        event.stopPropagation();
        return true;
      }
      if (event.altKey || event.ctrlKey || event.metaKey) return false;
      return adjacentReference(editor, event.key, event.shiftKey);
    },
    dispatchTransaction(tr) {
      if (tr.docChanged) window.clearTimeout(pending);
      const previous = view.state;
      const next = previous.apply(tr);
      view.updateState(next);
      const changed = next.doc !== previous.doc;
      if (!changed && next.selection.eq(previous.selection) && !tr.getMeta("projectReferences")) return;
      const bridge = current();
      if (changed && !tr.getMeta("projectReferences")) {
        const text = next.doc.textContent;
        bridge.onChange(text);
        bridge.setText(text);
      }
      if (view.composing) return;
      bridge.onSelectionChange();
      const { from, to, $from } = next.selection;
      const node = to === from + 1 ? $from.nodeAfter : null;
      bridge.selected(node?.type === composerSchema.nodes.conversationReference ? node.attrs.raw : null);
      const cursor = rawSelection(next.selection).start;
      for (const { resource } of bridge.triggers.getTriggers().values()) {
        resource.setCursorPosition(cursor);
      }
    },
  });

  element.addEventListener("keydown", confirmComposition, true);

  // Matching controlled values are echoes, not editor resets. A genuine
  // external value (including failed-send recovery) starts a new undo domain.
  function reconcile(text: string) {
    if (text === view.state.doc.textContent) return;
    window.clearTimeout(pending);
    view.updateState(stateFor(text));
    current().selected(null);
  }
  const handle: ComposerInputHandle = {
    element,
    get editable() { return view.editable; },
    get composing() { return view.composing; },
    get text() { return view.state.doc.textContent; },
    focus: (...args) => { if (view.editable) element.focus(...args); },
    getSelection: () => rawSelection(view.state.selection),
    setSelection(range) {
      view.dispatch(view.state.tr.setSelection(editorSelection(view.state.doc, range)));
    },
    setText(text) {
      reconcile(text);
      current().setText(text);
    },
    replaceRange(range, text) {
      replaceText(view, text, range);
      return handle.text;
    },
    restoreSelection(range, { ifFocusedWithText, onRestore } = {}) {
      if (ifFocusedWithText !== undefined && (!view.hasFocus() || handle.text !== ifFocusedWithText)) return;
      if (!view.hasFocus()) handle.focus({ preventScroll: true });
      handle.setSelection(range);
      onRestore?.();
    },
    clearHistory() {
      const { doc, selection } = view.state;
      view.updateState(EditorState.create({ doc, selection, plugins }));
    },
  };
  inputRef.current = handle;
  const unregister = registerComposerInput(handle);
  return {
    view, reconcile, refreshLabels,
    destroy() {
      window.clearTimeout(pending);
      element.removeEventListener("keydown", confirmComposition, true);
      unregister();
      inputRef.current = null;
      view.destroy();
    },
  };
}

export function RichComposerInput(props: ComposerInputProps) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<ReturnType<typeof mountEditor> | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const target = selected ? props.resolveThreadReference?.(referenceId(selected)) : undefined;
  const targetTitle = target?.title || (selected && `Conversation ${referenceId(selected).slice(0, 8)}`);
  const triggers = unstable_useTriggerPopoverRootContext();
  const aria = unstable_useTriggerPopoverAriaProps();
  const { isDisabled } = unstable_useComposerInput();
  const aui = useAui();
  const bridge: Bridge = {
    ...props, triggers, disabled: isDisabled, selected: setSelected,
    attach: file => {
      void aui.composer().addAttachment(file).catch(error => console.error("Error adding attachment:", error));
    },
  };
  const latest = useRef(bridge);
  useLayoutEffect(() => { latest.current = bridge; });
  useLayoutEffect(() => {
    const mounted = mountEditor(host.current!, () => latest.current);
    editor.current = mounted;
    return () => { editor.current = null; mounted.destroy(); };
  }, [props.inputRef]);
  useLayoutEffect(() => {
    if (props.value === aui.composer().getState().text) editor.current?.reconcile(props.value);
  }, [aui, props.value]);
  useLayoutEffect(() => {
    editor.current?.view.setProps({ editable: () => !isDisabled });
  }, [isDisabled]);
  useLayoutEffect(() => editor.current?.refreshLabels(), [props.resolveThreadReference]);

  return <div className="composer-input-row" onDrop={event => {
    event.preventDefault();
    const view = editor.current?.view;
    const text = event.dataTransfer.getData("text/plain");
    if (!text || event.dataTransfer.files.length || !view?.editable) return;
    const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
    if (pos !== undefined) view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));
    replaceText(view, text);
    view.focus();
  }}>
    <div ref={host} id="composer-input" className="composer-field composer-input" role="combobox"
      aria-label="Message" aria-autocomplete="list" aria-expanded={false}
      aria-placeholder={props.placeholder} aria-disabled={isDisabled} {...aria} />
    {target && props.selectThread && <button className="composer-reference-open" type="button"
      onClick={() => props.selectThread?.(target.id)}>Open {targetTitle}</button>}
  </div>;
}
