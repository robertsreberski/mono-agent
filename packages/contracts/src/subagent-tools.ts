/** Never available to a helper, regardless of the authored profile. */
export const SUBAGENT_HARD_DENY = Object.freeze([
  "Agent", "AgentManage", "AskUser", "SlackSendMessage", "TelegramSendMessage", "TelegramSendFile",
]);

/** AskParent is injected for persistent helpers, not granted by a tool ceiling. */
export const INLINE_SUBAGENT_UNGRANTABLE = Object.freeze([...SUBAGENT_HARD_DENY, "AskParent"]);
