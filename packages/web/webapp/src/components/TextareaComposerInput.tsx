import { useDeferredValue, useLayoutEffect, useMemo, useRef } from "react";
import rollbackStyles from "./textarea-composer.css?inline";
import type { ComposerInputProps } from "./ComposerInput";
import { ComposerPrimitive, useAui } from "@assistant-ui/react";
import { registerComposerInput, type ComposerInputHandle } from "../composer-input";
import { findConversationReferences } from "../conversation-references";
import { ConversationReferenceChip, ReferenceText } from "./ConversationReference";

// A title is almost never the same width as its UUID. Keep the actual input
// visible and in charge of caret placement, IME, scrolling and selection.
// Paint only the highlights behind it; give the titles their own hit targets
// in a single row above the text, outside the textarea's editing surface.
export function TextareaComposerInput({ inputRef, value, setText, placeholder, canUpload, onChange, onSelectionChange, suggestions }: ComposerInputProps) {
  const aui = useAui();
  const composing = useRef(false);
  const publish = useRef(onChange);
  useLayoutEffect(() => { publish.current = onChange; });
  const textarea = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const element = textarea.current!;
    const handle: ComposerInputHandle = {
      element,
      get composing() { return composing.current; },
      get editable() { return !element.disabled && !element.readOnly; },
      get text() { return aui.thread().composer().getState().text; },
      focus: (...args) => element.focus(...args),
      getSelection: () => ({
        start: element.selectionStart,
        end: element.selectionEnd,
        direction: element.selectionDirection,
      }),
      setSelection: ({ start, end, direction }) => element.setSelectionRange(start, end, direction),
      setText,
      replaceRange({ start, end }, replacement) {
        const text = handle.text;
        const next = text.slice(0, start) + replacement + text.slice(end);
        // Publish synchronously before restoring the controlled caret.
        publish.current(next, true);
        setText(next);
        return next;
      },
      restoreSelection(range, { ifFocusedWithText, onRestore } = {}) {
        requestAnimationFrame(() => {
          if (inputRef.current !== handle) return;
          const focused = document.activeElement === element;
          if (ifFocusedWithText !== undefined && (!focused || element.value !== ifFocusedWithText)) return;
          if (!focused) handle.focus({ preventScroll: true });
          handle.setSelection(range);
          onRestore?.();
        });
      },
    };
    inputRef.current = handle;
    const unregister = registerComposerInput(handle);
    return () => {
      unregister();
      inputRef.current = null;
    };
  }, [aui, inputRef, setText]);

  const mirrorRef = useRef<HTMLDivElement>(null);
  const draft = useDeferredValue(value);
  const refs = useMemo(() => findConversationReferences(draft), [draft]);
  const active = refs.length > 0;

  useLayoutEffect(() => {
    const input = textarea.current;
    const mirror = mirrorRef.current;
    if (!input || !mirror) return;
    const scroll = () => { mirror.scrollTop = input.scrollTop; };
    const resize = () => {
      // Account for a classic (non-overlay) scrollbar at the auto-grow cap.
      mirror.style.width = input.clientWidth < input.offsetWidth ? `${input.clientWidth}px` : "";
      scroll();
    };
    resize();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(resize);
    observer?.observe(input);
    input.addEventListener("scroll", scroll);
    return () => {
      observer?.disconnect();
      input.removeEventListener("scroll", scroll);
    };
  }, [active]);

  // A paste may have scrolled the input before the deferred text committed.
  useLayoutEffect(() => {
    if (mirrorRef.current && textarea.current) mirrorRef.current.scrollTop = textarea.current.scrollTop;
  }, [draft]);

  return (
    <>
      {active && <style>{rollbackStyles}</style>}
      {active && <div className="composer-references" role="group" aria-label="Conversation references">
        {[...new Set(refs.map(({ raw }) => raw))].map(raw => <ConversationReferenceChip key={raw} raw={raw} />)}
      </div>}
      <div className="composer-input-row">
        {active && <div className="composer-field composer-highlights" aria-hidden="true" ref={mirrorRef}>
          <ReferenceText text={draft} highlights={refs} />
          {/* Reserve the textarea's last empty line even after a trailing newline. */}
          {"\u200b"}
        </div>}
        <ComposerPrimitive.Input
          ref={textarea}
          id="composer-input"
          className="composer-field composer-input"
          placeholder={placeholder}
          aria-label="Message"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={false}
          {...suggestions?.aria}
          onCompositionStart={() => { composing.current = true; suggestions?.setComposing(true); }}
          onCompositionEnd={() => { composing.current = false; suggestions?.setComposing(false); }}
          rows={1}
          addAttachmentOnPaste={canUpload}
          submitMode="ctrlEnter"
          cancelOnEscape={false}
          unstable_focusOnRunStart={false}
          unstable_focusOnScrollToBottom={false}
          unstable_focusOnThreadSwitched={false}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (composing.current || event.nativeEvent.keyCode === 229) {
              if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) event.preventDefault();
              return;
            }
            if (suggestions?.onKeyDown(event.nativeEvent)) {
              event.preventDefault();
              event.stopPropagation();
              return;
            }
            // assistant-ui's queue shortcut otherwise skips form capture entirely.
            if (event.key === "Enter" && event.shiftKey && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.currentTarget.closest("form")?.requestSubmit();
            }
          }}
          onChange={(event) => {
            // The input can arrive in a later task than the clipboard event.
            const type = (event.nativeEvent as InputEvent).inputType;
            onChange(event.currentTarget.value, type === "insertFromPaste" || type === "insertFromDrop"
              || type === "historyUndo" || type === "historyRedo");
            onSelectionChange();
          }}
          onSelect={onSelectionChange}
          onKeyUp={onSelectionChange}
          onClick={onSelectionChange}
        />
      </div>
    </>
  );
}
