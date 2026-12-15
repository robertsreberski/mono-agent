import type { ReactNode } from "react";
import { findConversationReferences } from "../conversation-references";
import { useConsoleStore } from "../console-store";
import { Icon } from "./Icon";

export function ConversationReferenceChip({ raw }: { readonly raw: string }) {
  const { resolveThreadReference, selectThread } = useConsoleStore();
  const id = raw.slice("web:".length).split("#")[0]!.toLowerCase();
  const thread = resolveThreadReference(id);
  const label = thread?.title || `Conversation ${id.slice(0, 8)}`;
  const props = { className: "conversation-reference", title: raw, "aria-label": label };
  // The only text node is the reference. Native selection, copy and Quote
  // keep it verbatim, including capitalization and the optional day suffix.
  const content = <><Icon name="threads" size={13} /><span>{raw}</span></>;
  return thread
    ? <button type="button" {...props} onClick={() => selectThread(thread.id)}>{content}</button>
    : <span role="note" {...props}>{content}</span>;
}

export function ReferenceText({ text }: { readonly text: string }) {
  const parts: ReactNode[] = [];
  let from = 0;
  for (const { raw, start } of findConversationReferences(text)) {
    parts.push(text.slice(from, start), <ConversationReferenceChip key={start} raw={raw} />);
    from = start + raw.length;
  }
  parts.push(text.slice(from));
  return <>{parts}</>;
}
