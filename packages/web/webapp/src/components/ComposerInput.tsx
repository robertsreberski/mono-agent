import { useDeferredValue, useLayoutEffect, useMemo, useRef, type ReactNode, type RefObject } from "react";
import { findConversationReferences } from "../conversation-references";
import { ConversationReferenceChip, ReferenceText } from "./ConversationReference";

// A title is almost never the same width as its UUID. Keep the actual input
// visible and in charge of caret placement, IME, scrolling and selection.
// Paint only the highlights behind it; give the titles their own hit targets
// in a single row above the text, outside the textarea's editing surface.
export function ComposerInput({ inputRef, value, children }: {
  readonly inputRef: RefObject<HTMLTextAreaElement | null>;
  readonly value: string;
  readonly children: ReactNode;
}) {
  const mirrorRef = useRef<HTMLDivElement>(null);
  const draft = useDeferredValue(value);
  const refs = useMemo(() => findConversationReferences(draft), [draft]);
  const active = refs.length > 0;

  useLayoutEffect(() => {
    const input = inputRef.current;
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
  }, [inputRef, active]);

  // A paste may have scrolled the input before the deferred text committed.
  useLayoutEffect(() => {
    if (mirrorRef.current && inputRef.current) mirrorRef.current.scrollTop = inputRef.current.scrollTop;
  }, [inputRef, draft]);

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
        {children}
      </div>
    </>
  );
}
