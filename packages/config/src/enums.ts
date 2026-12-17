/**
 * Closed enum sets shared by JSON validation and the config-view builder's
 * select options, so the two surfaces never drift.
 */

/**
 * Closed set of reasoning-effort hints, validated by the loader's
 * `runtime.effort` parsing and surfaced as the runtime effort options.
 */
export const EFFORT_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;

/**
 * The profile `model` value that runs a saved profile through the official
 * Antigravity CLI (`agy`) instead of the built-in runtime. The leading `@`
 * keeps it apart from every model reference (`provider:model`) and every
 * `subagents.models` choice name (lowercase kebab-case), and earlier readers
 * refuse it instead of running the profile on the built-in runtime.
 */
export const ANTIGRAVITY_CLI_ROUTE = "@antigravity-cli";

/**
 * Antigravity execution modes a profile may pin, from least to most
 * permissive: `read-only` requires saved deny rules for writes, commands, MCP and web
 * actions; `accept-edits` and `auto` (the default) are Antigravity's own modes
 * over request-review permissions; `skip-permissions` is the CLI's
 * `--dangerously-skip-permissions`, only ever the operator's explicit choice.
 */
export const ANTIGRAVITY_MODES = ["read-only", "accept-edits", "auto", "skip-permissions"] as const;

/** Tools whose blocks the `read-only` deny rules honor: writes, commands and web access. */
export const ANTIGRAVITY_READ_ONLY_HONORED_TOOLS = ["Write", "Edit", "Bash", "Exec", "WebFetch", "WebSearch"] as const;

/** Recognized CLI efforts. The selected ACP model must also offer the level. */
export const ANTIGRAVITY_EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"] as const;

/** Tools Antigravity can exercise itself; a block on any of them cannot be honored by its loop. */
export const ANTIGRAVITY_CAPABLE_TOOLS = ["Read", "Glob", "Grep", "Write", "Edit", "Bash", "Exec", "WebFetch", "WebSearch"] as const;

/** Built-in memory store implementation. */
export const MEMORY_BACKENDS = ["bujo"] as const;

/** Strict capability tiers for the built-in BuJo memory backend. */
export const MEMORY_MODES = ["lite", "journal", "bujo"] as const;

/** Supported memory persistence policies. */
export const MEMORY_WRITE_MODES = ["disabled", "append-host-summary", "capture"] as const;

/** Embedding providers supported by the built-in memory backend. */
export const MEMORY_EMBEDDINGS_PROVIDERS = ["ollama", "lmstudio", "openai"] as const;

/** Embedding query/document instruction presets; `auto` selects per model at index build. */
export const MEMORY_EMBEDDINGS_INSTRUCTIONS = ["auto", "search", "none", "query", "qwen3"] as const;

/** Chat-LLM providers supported by BuJo capture. */
export const MEMORY_LLM_PROVIDERS = ["ollama", "agent-host"] as const;

/** Sentinel in tools.allowedTools meaning "all built-in tools" (an allow-all wildcard). */
export const ALLOW_ALL_TOOLS = "*";

/**
 * Built-in tools removed by a rename, mapped to their current name.
 *
 * Unlike the snake_case input aliases these names are NOT accepted: the old
 * name is not registered, so a policy entry that still uses it silently grants
 * nothing — and a stale deny entry silently stops denying the renamed tool.
 * Every tool-policy validator reports the rename instead of ignoring it.
 */
export const RENAMED_TOOL_NAMES: Readonly<Record<string, string>> = {
  AgentSend: "AgentManage",
};

/** The current name for a tool retired by a rename, or undefined when the name is not retired. */
export function renamedToolName(name: string): string | undefined {
  return Object.hasOwn(RENAMED_TOOL_NAMES, name) ? RENAMED_TOOL_NAMES[name] : undefined;
}

/** The shared migration diagnostic for one retired tool name in a policy list. */
export function renamedToolMessage(name: string, field: string): string {
  return `${field} lists ${name}, which was renamed to ${String(renamedToolName(name))}. `
    + `There is no alias: rename the entry to ${String(renamedToolName(name))}.`;
}

/** Retired request names, including exact former first-party MCP policy entries.
 * This is a retirement registry, never an alias resolver. */
const RETIRED_HISTORY_SCOPES: Readonly<Record<string, string>> = Object.freeze(Object.fromEntries(
  ([['ConversationHistory', 'conversation_history', 'conversation', 'said'],
    ['SessionHistory', 'session_history', 'session', 'tools'],
    ['RunHistory', 'run_history', 'run', 'runs']] as const).flatMap(([name, snake, server, scope]) =>
    [name, snake, `mcp__mono-agent-${server}-history__${name}`, `mcp__mono-agent-${server}-history__${snake}`, `mcp__mono-agent-${server}-history__*`]
      .map(name => [name, scope])),
));

export function retiredHistoryToolMessage(name: string, field: string): string | undefined {
  const scope = Object.hasOwn(RETIRED_HISTORY_SCOPES, name) ? RETIRED_HISTORY_SCOPES[name] : undefined;
  return scope === undefined ? undefined : `${field} lists removed tool ${name}. Replace it with History (scope:"${scope}"); there are no aliases. Allowing History grants all host-supported scopes; denying it blocks the whole tool.`;
}
