/**
 * Window event asking the open conversation view to land on one message, from
 * outside the conversation (the Inbox). The caller selects the conversation
 * itself in the same handler; the conversation view, always mounted, then
 * pages back to the message, scrolls it into view and focuses it, exactly as a
 * branch's fork-point jump does. Without a `messageId` the view opens at the
 * latest message and says so.
 */
export const OPEN_MESSAGE_EVENT = "mono-agent:open-message";

export interface MessageTargetRequest {
  readonly threadId: string;
  /** A message of `threadId`, as the server verified it. */
  readonly messageId?: string;
  /** An `AskUser` call inside `messageId` to land on instead of the message's top. */
  readonly toolCallId?: string;
}

export const requestMessageTarget = (request: MessageTargetRequest): void => {
  window.dispatchEvent(new CustomEvent<MessageTargetRequest>(OPEN_MESSAGE_EVENT, { detail: request }));
};

/** What the operator is told when a notification cannot land on its own message. */
export const MESSAGE_TARGET_UNNAMED = "This notification doesn’t point to a specific message, so the conversation opens at its latest.";
export const MESSAGE_TARGET_MISSING = "Couldn’t find the message this notification is about, so the conversation opens at its latest.";
