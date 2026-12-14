import { useDeferredValue, useLayoutEffect, useMemo, useRef, type RefObject } from "react";
import { ComposerPrimitive, useAui } from "@assistant-ui/react";
import { registerComposerInput, type ComposerInputHandle } from "../composer-input";
import { findConversationReferences } from "../conversation-references";
import { ConversationReferenceChip, ReferenceText } from "./ConversationReference";

// A title is almost never the same width as its UUID. Keep the actual input
// visible and in charge of caret placement, IME, scrolling and selection.
// Paint only the highlights behind it; give the titles their own hit targets
// in a single row above the text, outside the textarea's editing surface.
export function ComposerInput({ inputRef, value, setText, placeholder, canUpload, onChange, onSelectionChange }: {
  readonly inputRef: RefObject<ComposerInputHandle | null>;
  readonly value: string;
  readonly setText: (text: string) => void;
  readonly placeholder: string;
  readonly canUpload: boolean;
  readonly onChange: (text: string) => void;
  readonly onSelectionChange: () => void;
}) {
  const aui = useAui();
  const textarea = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const element = textarea.current!;
    const handle: ComposerInputHandle = {
      element,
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
        // Preserve the thread composer's quick-reply write. Draft restoration
        // and skill insertion use the controlled input hook's setText instead.
        aui.thread().composer().setText(next);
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
      {active && <div className="composer-references" role="group" aria-label="Conversation references">
        {[...new Set(refs.map(({ raw }) => raw))].map(raw => <ConversationReferenceChip key={raw} raw={raw} />)}
      </div>}
      <div className="composer-input-row">
        {active && <div className="composer-highlights" aria-hidden="true" ref={mirrorRef}>
          <ReferenceText text={draft} highlights={refs} />
          {/* Reserve the textarea's last empty line even after a trailing newline. */}
          {"\u200b"}
        </div>}
        <ComposerPrimitive.Input
          ref={textarea}
          id="composer-input"
          className="composer-input"
          placeholder={placeholder}
          aria-label="Message"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={false}
          rows={1}
          addAttachmentOnPaste={canUpload}
          submitMode="ctrlEnter"
          cancelOnEscape={false}
          unstable_focusOnRunStart={false}
          unstable_focusOnScrollToBottom={false}
          unstable_focusOnThreadSwitched={false}
          onChange={(event) => {
            onChange(event.currentTarget.value);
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
