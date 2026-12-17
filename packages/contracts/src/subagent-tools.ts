import type { SubagentAccess } from "./subagent-routes.js";

/** Never available to a helper, regardless of the authored profile. */
export const SUBAGENT_HARD_DENY = Object.freeze([
  "Agent", "AgentManage", "AskUser", "SlackSendMessage", "TelegramSendMessage", "TelegramSendFile",
]);

/** AskParent is injected for persistent helpers, not granted by a tool ceiling. */
export const INLINE_SUBAGENT_UNGRANTABLE = Object.freeze([...SUBAGENT_HARD_DENY, "AskParent"]);

const read = Object.freeze(["Read", "Glob", "Grep", "WebFetch", "WebSearch"]);
const edit = Object.freeze([...read, "Write", "Edit"]);
const auto = Object.freeze([...edit, "Bash", "Exec"]);

/** A native tool list can only narrow its level. Unrestricted does not implicitly opt in to extra tools. */
export const SUBAGENT_NATIVE_TOOLS = Object.freeze({
  "read-only": { preset: read, ceiling: read },
  edit: { preset: edit, ceiling: edit },
  auto: { preset: auto, ceiling: auto },
  unrestricted: { preset: auto, ceiling: Object.freeze([...auto, "NodeRepl"]) },
} satisfies Record<SubagentAccess, { preset: readonly string[]; ceiling: readonly string[] }>);
