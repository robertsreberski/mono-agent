import {
  unstable_useComposerInput,
  useAui,
} from "@assistant-ui/react";
import { history, isHistoryTransaction } from "prosemirror-history";
import { EditorState, TextSelection } from "prosemirror-state";
import { Decoration, DecorationSet, EditorView } from "prosemirror-view";
import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { composerDocument, composerSchema, editorSelection, projectReferences, rawSelection } from "../composer-document";
import { adjacentReference, beforeInput, composerKeys, copySelection, insertLineBreak, replaceText } from "../composer-editing";
import { registerComposerInput, type ComposerEditOrigin, type ComposerInputHandle, type ComposerRange } from "../composer-input";
import { Icon } from "./Icon";

interface ComposerInputProps {
  readonly inputRef: RefObject<ComposerInputHandle | null>;
  readonly value: string;
  readonly setText: (text: string) => void;
  readonly placeholder: string;
  readonly canUpload: boolean;
  readonly onChange: (text: string, origin: ComposerEditOrigin) => void;
  readonly onSelectionChange: () => void;
  readonly suggestions?: {
    readonly confirmEnter: () => boolean;
    readonly onKeyDown: (event: KeyboardEvent) => boolean;
    readonly setComposing: (value: boolean) => void;
    readonly aria: { "aria-expanded": boolean; "aria-controls"?: string; "aria-activedescendant"?: string };
  };
  readonly resolveThreadReference?: (id: string) => { id: string; title: string } | undefined;
  readonly selectThread?: (id: string) => void;
}

type Bridge = ComposerInputProps & {
  readonly disabled: boolean;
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
    if (view.composing) return "composing";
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

  let programmatic = false;
  let pasting: ComposerRange | undefined;
  let pendingEnter: KeyboardEvent | undefined;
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
      beforeinput(editor, event) {
        // Software keyboards can emit insertParagraph with no preceding keydown.
        const shift = pendingEnter?.shiftKey;
        pendingEnter = undefined;
        if (event.inputType === "insertParagraph" && !shift && !event.isComposing && !editor.composing
          && current().suggestions?.confirmEnter()) {
          event.preventDefault();
          return true;
        }
        return beforeInput(editor, event);
      },
      compositionstart() {
        pendingEnter = undefined;
        current().suggestions?.setComposing(true);
        return false;
      },
      compositionend() {
        current().suggestions?.setComposing(false);
        // Let PM's own handler finish reading the final composing DOM first.
        scheduleProjection();
        return false;
      },
      blur() { pendingEnter = undefined; return false; },
      keydown(editor, event) {
        pendingEnter = undefined;
        if (editor.composing || event.isComposing || event.keyCode === 229) return true;
        // Android Chrome skips PM's normal keydown dispatch for keyCode 13,
        // even with modifiers. Keep modified Enter on the guarded form path.
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          event.stopPropagation();
          if (editor.editable && !current().suggestions?.onKeyDown(event)) element.closest("form")?.requestSubmit();
          return true;
        }
        // Leave the native default intact but bypass PM's keydown handler:
        // iOS would otherwise dispatch a fallback Enter 200ms after our
        // beforeinput transaction. The same owner handles Gboard and desktop.
        if ((event.key === "Enter" || event.keyCode === 13) && !event.ctrlKey && !event.metaKey && !event.altKey) {
          if (event.repeat && current().suggestions?.aria["aria-expanded"]) event.preventDefault();
          else pendingEnter = event;
          return true;
        }
        return false;
      },
      keyup(editor, event) {
        // WebKit can deliver a hardware key pair without any beforeinput.
        // Only that pair needs a fallback; never arm it for IME/keyCode 229.
        if (event.key !== "Enter" || !pendingEnter) return false;
        const key = pendingEnter;
        pendingEnter = undefined;
        if (key.defaultPrevented || editor.composing || event.isComposing || !editor.editable) return false;
        if (key.shiftKey || !current().suggestions?.confirmEnter()) insertLineBreak(editor.state, editor.dispatch);
        return false;
      },
      paste(editor, event) {
        event.preventDefault();
        const data = event.clipboardData;
        if (!data || !editor.editable) return true;
        const files = Array.from(data.files);
        if (files.length && current().canUpload) {
          files.forEach(current().attach);
        } else {
          const text = data.getData("text/plain");
          if (text) {
            const range = handle.getSelection();
            pasting = range;
            try { handle.replaceRange(range, text); } finally { pasting = undefined; }
          }
        }
        return true;
      },
      // The surrounding attachment dropzone handles files during capture.
      // Text is handled at the row even when capture prevents native insertion.
      drop(_editor, event) { event.preventDefault(); return true; },
    },
    handleKeyDown(editor, event) {
      // A native block mutation can make readDOMChange dispatch its own
      // Enter. It represents an edit, never a request to choose a suggestion.
      if (!event.isTrusted && event.key === "Enter") {
        pendingEnter = undefined;
        return insertLineBreak(editor.state, editor.dispatch);
      }
      if (current().suggestions?.onKeyDown(event)) {
        event.stopPropagation();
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
      const projecting = !!tr.getMeta("projectReferences");
      if (changed && (!projecting || previous.doc.textContent !== next.doc.textContent)) {
        const text = next.doc.textContent;
        bridge.onChange(text, projecting || isHistoryTransaction(tr) ? "programmatic"
          : pasting ? { paste: pasting } : programmatic ? "programmatic" : "typed");
        bridge.setText(text);
      }
      if (view.composing) return;
      bridge.onSelectionChange();
      const { from, to, $from } = next.selection;
      const node = to === from + 1 ? $from.nodeAfter : null;
      bridge.selected(node?.type === composerSchema.nodes.conversationReference ? node.attrs.raw : null);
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
      programmatic = true;
      try { replaceText(view, text, range); } finally { programmatic = false; }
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
  const { isDisabled } = unstable_useComposerInput();
  const aui = useAui();
  const bridge: Bridge = {
    ...props, disabled: isDisabled, selected: setSelected,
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
    props.inputRef.current?.replaceRange(rawSelection(view.state.selection), text);
    view.focus();
  }}>
    <div ref={host} id="composer-input" className="composer-field composer-input" role="combobox"
      onScroll={({ currentTarget }) => currentTarget.toggleAttribute("data-scrolled", currentTarget.scrollTop > 0)}
      aria-label="Message" aria-autocomplete="list" aria-expanded={false}
      aria-placeholder={props.placeholder} aria-disabled={isDisabled} {...props.suggestions?.aria} />
    {target && props.selectThread && <button className="composer-reference-open" type="button"
      onClick={() => props.selectThread?.(target.id)}>
      <Icon name="threads" size={13} /><span>Open {targetTitle}</span>
    </button>}
  </div>;
}
