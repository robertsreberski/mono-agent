---
title: "Tool policy"
description: "Allow or deny built-in and app-owned tools while keeping external MCP server boundaries explicit."
sidebar:
  order: 1
---

The tool policy decides which tools an agent may call — built-in tools (Read, Bash, …) and policy-gated app-owned MCP tools such as `History`, `MemoryJournal`, `SetConversationTitle`, `SetAgentLogo`, `SuggestReplies`, `Remember`, and adapter send tools. It is **allow-all by default**: an agent with no `tools` block gets every policy-gated tool, and you subtract from there. You declare it under `tools.allowedTools` / `tools.disallowedTools` (coverage: `config`), with deny always winning and overlaps rejected up front. External MCP-server tools use server declaration as their boundary instead.

## Allow-all by default

If you set no `tools` block, or omit `allowedTools`, the agent can call **every** built-in, the eligible app-owned history, web-title, structured-question, and durable-memory-write tools, and every enabled channel's send tools. There is no allowlist to curate before an agent can do anything — you start open and remove what you don't want. `allowedTools` accepts four shapes:

| `tools.allowedTools` | Result |
| --- | --- |
| omitted | **all tools** (the default) |
| `["*"]` | all tools (explicit allow-all) |
| `["*", "Read"]` | all tools (`"*"` dominates named entries) |
| `["Read", "Bash"]` | just those tools |
| `[]` | **no policy-gated tools** — a deliberate chat-only agent |

```json
{
  "tools": {
    "allowedTools": ["*"]
  }
}
```

An explicit empty list is still expressible and still meaningful: `"allowedTools": []` means the agent can hold a conversation but cannot read files, run commands, or send proactively. It does not remove tools this policy never gated — see the caution below. [`validate` / `doctor`](/observability/cli-reference/#validate) reports that as `waiting` (never a silent `ok`) so an accidental empty list surfaces, while allow-all reports `All tools allowed.`

In guided init, **Allow all tools** remains the default product choice. The flow explicitly names the resulting code-execution, file, web, and enabled channel-send surface before accepting it. If no enforceable sandbox constrains the runtime, a second confirmation is required before continuing; the review never presents allow-all as a risk-free default.

:::note
Allow-all is the **config** default, not a programmatic one. For code-defined agents built directly on `@mono-agent/conversation`, the no-config safety net is the opposite: `failClosedToolPolicy()` returns `{ allowedTools: [], disallowedTools: [] }` — an empty, fail-closed policy — so a harness constructed with no policy starts with zero tools until you pass one. The allow-all default lives in the config loader, not the harness.
:::

:::caution
**Enforcement is uniform.** Every route runs the Pi runtime, which projects the
policy directly instead of silently widening the tool surface. A specific list is
the agent's complete surface of policy-gated tools, and any `disallowedTools`
entry is honored for built-ins and policy-gated app-owned tools. `MemoryRecall`
is the exception: neither list gates it; disable it with
`memory.recallTool.enabled: false`. There is no route that
downgrades a restrictive policy to allow-all — a combination the runtime cannot
enforce fails before provider startup.

**`[]` is chat-only for the tools this policy gates.** It does not switch off the
two families listed under [Tools not gated by allowedTools](#tools-not-gated-by-allowedtools):
an external server declared in `tools.mcpServers` / `tools.mcpConfigPath` still
contributes its tools, and `MemoryRecall` still comes from
`memory.recallTool.enabled`. A genuinely tool-free agent needs `[]` *and* no
declared MCP server *and* recall left off. `MemoryJournal` is different: it
requires that same memory-read enablement and an affirmative local capability,
but is also removed by `[]` or its own deny entry.
:::

Runtime discovery still exposes this distinction as
`RuntimeCapabilities.tool_policy`. The Pi bridge always reports
`"projected"`, meaning it enforces the allow/deny lists directly. A custom
structural bridge (injected via `MonoRuntimeLike`) that omits the field has
unknown tool-policy capability and should be treated conservatively.

## allowedTools / disallowedTools

| Key | Type | Behavior |
| --- | --- | --- |
| `tools.allowedTools` | `string[]` | The allowlist. Omitted or containing `"*"` means all tools; a specific named-only list narrows to those names; `[]` means none. |
| `tools.disallowedTools` | `string[]` | The denylist. Tools named here are always blocked, even under allow-all. |

Two rules govern how the lists combine:

- **Deny wins.** A tool in `disallowedTools` is blocked regardless of anything else — including allow-all. `disallowedTools` is how you subtract a single tool from the open default without switching to an explicit allowlist.
- **Overlap is rejected, not resolved.** If the same tool name appears in *both* lists, agent creation fails with an `invalid_tool_policy` error (`"Tools cannot be both allowed and disallowed."`) reporting the overlapping names. The policy is not silently reconciled — you must fix the config.

Each list must contain unique, non-empty strings; duplicate names within a single list also raise `invalid_tool_policy`. Name matching is case-insensitive for duplicate detection.

```json
{
  "tools": {
    "disallowedTools": ["Bash"]
  }
}
```

:::note
The example above keeps allow-all (every tool stays available) but denies `Bash` — the agent can read, edit, fetch, and send, just not run shell commands. To go the other way and hand-pick a minimal surface, list the exact names in `allowedTools` instead.
:::

## Deny enforcement

[Inline reply files](/tools/rich-replies/) use `artifacts.replyFiles.inline`,
not a tool. An explicit boolean wins; otherwise the allow list must include
`*` and the deny list must not include `*`. To migrate, remove the retired
`PublishReplyFile` entry. For the main agent, enable the setting for an allow
entry or disable it for a deny entry. For subagents, just remove the entry;
they do not publish reply files. A request-scoped tool override disables
publication.

`disallowedTools` filters the built-in tools (`Read`, `Bash`, …), the progressive-disclosure `ReadSkill` tool, and every policy-gated app-owned tool: `History`, `MemoryJournal`, `Remember`, `ProviderUsage`, `SetConversationTitle`, `SetAgentLogo`, `SuggestReplies`, `ProposeRestart`, `PeerAgent`, `AskUser`, adapter send tools (`SlackSendMessage`, `TelegramSendMessage`, `TelegramSendFile`), console project/tag/conversation/wake tools, and the shared Chrome tools (`BrowserStatus`, `BrowserHandoff`). The Pi runtime honors the effective merged request/run policy for all of those on every route, including authoritative request overrides and global `"*"` denies. Denied app-owned tools are not offered to the model and cannot be invoked through the runtime.

`MemoryRecall` is deliberately exempt from both `allowedTools` and `disallowedTools`, including request overrides that preserve its configured endpoint. Its off switch is `memory.recallTool.enabled: false`; this does not disable automatic memory context. See [Tools not gated by allowedTools](#tools-not-gated-by-allowedtools).

:::caution
**Known limitation — external MCP tools on pi.** Arbitrary tools advertised by an external MCP server are **not** deny-filtered on the engine-turn runtime yet. Listing such a tool in `disallowedTools` has no effect there. To hard-restrict an external MCP tool on pi, **don't declare its server** in `mcp.json` / `tools.mcpServers` — server declaration, not the denylist, is what governs its availability. (The app-owned adapter send tools are exempt from this limitation: they are gated by the app, so their `disallowedTools` entries are honored everywhere.)
:::

## Built-in tool names

These are the names recognized for built-in runtime tools (coverage: `config`, gated by this policy):

Managed built-ins: `Read`, `Write`, `Edit`, `Glob`, `Grep`, `Bash`, `Exec`,
`NodeRepl`, `WebFetch`, `WebSearch`. They are supplied through the Pi runtime's
managed tool seam on every route.

`Exec` runs direct argv; `Bash` is reserved for shell syntax. `NodeRepl`
evaluates JavaScript in one REPL child per run. Code run by `Exec`, `Bash`, or
`NodeRepl` is further constrained by the [sandbox](/tools/sandbox/) (filesystem
scopes and network policy) when `sandbox.mode` is `native`. The allowlist
controls *whether* a tool exists; the sandbox controls *what it can reach*. See
[Tools and guards](/runtime/tools-and-guards/).

## Adapter send tools

The app can expose MCP tools that send messages back out through an already-enabled channel adapter: `SlackSendMessage`, `TelegramSendMessage` (optionally with non-blocking reply buttons), `TelegramSendFile` (document or photo), and one structured `AskUser` tool across web, Slack, and Telegram (coverage: `config`).

Under **allow-all** these are available automatically once the matching channel is enabled — you do not add them to any list. They only need an explicit `allowedTools` entry when you switch to a hand-picked allowlist: in that case, add the exact tool name **in addition** to valid `slack.*` / `telegram.*` adapter config. Either way, `disallowedTools` can remove them.

```json
{
  "tools": {
    "allowedTools": ["Read", "Grep", "SlackSendMessage", "TelegramSendMessage"]
  }
}
```

:::note
The adapter's own allowlist (channels/chats it may post to) remains the destination boundary — allowing the tool does not widen where messages can go. See [Delivery and send tools](/channels/delivery-and-send-tools/), [Slack](/channels/slack/), and [Telegram](/channels/telegram/).
:::

## History

Allow `History` (or `mcp__mono-agent-history__History` or the server wildcard
`mcp__mono-agent-history__*`) to grant **all host-supported history scopes**.
Denying any of those names, or `*`, denies the whole tool. Deny wins at config
time and after request overrides. There is no per-scope policy or old-name alias.
New agents' default safe tools include History, so tools/runs evidence is allowed
as well as said when the host supports it. History remains parent-only: it is not
a known child tool name or a child typo suggestion.

Scope is required: `said` reads retained quotations and permitted tool text,
`tools` reads prior tool calls/results, and `runs` reads run outcomes. `said`
requires continuity; the other scopes do not. Standalone composition supports
only said; the controller supplies route-dependent capabilities. Missing or
malformed scope metadata advertises no scope, and endpoint failures suppress
retrieval guidance. See [History](/tools/mcp/#history) for exact calls and limits.

Retired names/spellings in root or subagent allow/deny lists fail with an indexed
migration diagnostic. Remove the entire retired history config block; even an
empty or false block is rejected. Custom soul references, including prose, fail
startup and validate with a file and line. Identity, skills and subagent prompt
references receive doctor warnings. No config, prompt or retained data is rewritten.


## ReadConversation

`ReadConversation` requires `tools.conversationRead.enabled: true` and a verified
owner web turn. Allow `ReadConversation`, `mcp__mono-agent-console-projects__ReadConversation`,
`mcp__mono-agent-console-projects__*`, or `*`; an exact, server or global deny wins.
This grant does not change `History` permissions or add channel access. See
[reading another web conversation](/tools/mcp/#read-another-web-conversation).

## MemoryJournal

`MemoryJournal` is the app-owned, read-only chronological view over curated local
Lite, Journal, or BuJo records. It has two gates: `memory.recallTool.enabled` must
be on, and normal app-tool policy must allow it. Under allow-all it is offered
when the local store affirms support; a restrictive allowlist must name
`MemoryJournal`, `mcp__mono-agent-memory-journal__MemoryJournal`, or the server
wildcard `mcp__mono-agent-memory-journal__*`. Exact, server, or global deny wins.
There is no legacy alias.

The tool is omitted when memory is absent, explicit reads are disabled, or the
store is unsupported. A supported empty date range is a successful
`noData: true` result. See [MCP servers](/tools/mcp/#memoryjournal-curated-chronology)
for its strict range, snapshot, cursor, privacy, and evidence contracts.

## SuggestReplies

`SuggestReplies` is an app-owned, request-scoped tool only for web-console
conversation replies, including web-bound job wakes. Allow-all permits it;
restrictive `tools.allowedTools` must include the name, and deny wins.
It adds non-blocking choices rather than waiting for a response. Use `AskUser`
when the run must wait. See [web-only quick replies](./rich-replies.md#web-only-quick-replies)
for label limits, persistence, and unsupported-destination behavior.

## BrowserStatus and BrowserHandoff

`Browser`, `BrowserStatus` and `BrowserHandoff` are app-owned, request-scoped
tools. Only an independently confirmed owner turn in the web console can
receive them. An extension connection, a successful prerequisite check, or a
legacy console hint is not permission. Neither reading `mono-agent-browser`
nor naming the skill grants a tool. On compatible web clients **+ → Agent
access → Browser** permits lazy use by default. Cron, webhook, voice recording,
continuation and other channel turns do not get this agent-started access.

- `Browser({ action, … })` uses a web browser, one typed action per call
  (`open`, `snapshot`, `click`, `fill`, `select`, `press`, `tabs`, …). The
  agent chooses an offered `browser` on first use: `shared` for signed-in work
  in the conversation’s Chrome group, `isolated` for a fresh browser without
  sign-ins. It must name that mode on every action. Calling `BrowserStatus`
  or `BrowserHandoff` first chooses Chrome. No switching. It runs `agent-browser`
  (`tools.web.fetch.browserCommand`) through the turn's own sandbox, with a
  fresh private session per turn, and takes no selectors, script or cookie
  commands. It refuses to type into password and one-time-code fields: the
  agent hands those to the user with `BrowserHandoff`. When it cannot confirm
  a field's type, or the user is driving the tab its own session is on, it
  does nothing (`field_check_failed`, `user_driving`). It holds its own
  shared-Chrome capability, separate from `Bash` and `Exec`, so their tab is
  never mistaken for its own. Its private session directory is writable from
  the sandbox, so the host signals no process by a pid found there and keeps
  a screenshot only as a fresh, single-link PNG of at most 5 MB. The console
  shows each step in Activity. Any action can carry an optional
  `description` (at most 100 characters), a short reason for the step. The
  tool drops it before running the step: it is never sent to `agent-browser`
  or returned in the answer. The console shows it only as described in
  [the Chrome extension guide](../observability/chrome-extension.md). Each answer keeps a small structured outcome
  for the browser card even when its page text or image
  is too large to keep whole (an app-owned tool's `_meta`
  `"mono-agent/retain-structured-content": true`, honoured only for private
  request-scoped servers).
- `BrowserStatus` reports the conversation's Chrome tab group: its tabs, which
  ones the user shared, and who is driving.
- `BrowserHandoff({ reason, targetId? })` asks the user to sign in, solve a
  CAPTCHA or approve a second factor in their Chrome. It blocks until the user
  presses Done or Cancel (in the page or the console), ten minutes pass, or the
  turn ends.

Allow-all permits all three. A restrictive `tools.allowedTools` must name them
(qualified names such as `mcp__mono-agent-shared-browser__BrowserStatus` also
match), and deny wins. `Browser` runs processes, so it is offered only when
`Bash` or `Exec` is allowed too, and the server wildcard
`mcp__mono-agent-shared-browser__*` does not grant it: name `Browser` (or allow
everything).

Agent-started Chrome gets one private typed-tool grant, never a shell
environment. Only legacy manual shared dispatches set `AGENT_BROWSER_CDP` and
`AGENT_BROWSER_SESSION` for foreground `Bash` and `Exec`. The
[CLI selected for `Browser`](../observability/chrome-extension.md#which-command-does-the-agent-use)
is not added to `PATH`. A shell command such as `agent-browser --version`
needs its own `PATH` entry or an explicit executable path. Children
and background jobs do not inherit these values. Isolated turns offer only
`Browser` among these three tools, without a shared environment.

## SetAgentLogo

`SetAgentLogo` is an app-owned, request-scoped tool for ordinary owner web turns
when the console grants access. Deny `SetAgentLogo` (or its qualified name
`mcp__mono-agent-agent-logo__SetAgentLogo`) to reserve logo edits for the
operator. An explicit allowlist must include it to offer it; deny still wins,
including under a request policy override. The tool sets or replaces a logo but
cannot remove it. See [the agent logo tool](./mcp.md#setagentlogo-web-console-identity).

## SetConversationTitle

`SetConversationTitle` is an app-owned, request-scoped MCP tool supplied only to
ordinary interactive web turns whose title remains automatic. It accepts one
normalized semantic title of at most 80 characters. Under a specific allowlist,
include `SetConversationTitle`; deny still wins. Trigger-created and archived
threads are ineligible, and any user rename permanently locks the title against
agent updates. If it is unavailable or unused, the web console keeps its
existing first-user-message fallback. See
[MCP servers](/tools/mcp/#setconversationtitle-web-conversation-naming) for the
request and persistence boundary.

## `Remember`

`Remember` durably stores one explicitly stated fact in long-term memory. Unlike
read-only `MemoryRecall` it **is** allowlist-gated, so an operator can withhold
durable writes while keeping recall: under allow-all it is offered
automatically, a restrictive `allowedTools` must name `Remember`, and
`disallowedTools` removes it with deny winning.

Policy is necessary but not sufficient. The tool also requires a configured
memory block with `memory.rememberTool.enabled` left on, and a store that can
actually accept writes, excluding read-only stores. See [MCP servers](/tools/mcp/#remember-durable-memory-writes) for the
storage contract and the credential-rejection boundary.

## Tools not gated by allowedTools

Two families are never gated by `allowedTools` and are unaffected by the allow-all / specific-list choice:

- **`MemoryRecall`** — auto-provisioned from `config.memory.recallTool.enabled`; also exempt from `disallowedTools`. Set that enablement to `false` to remove it. See [Capture & recall](/memory/capture-and-recall/).
- **MCP-server tools** (`mcp__…`) — governed by whether their server is declared, not by the allowlist. See below and [MCP servers](/tools/mcp/).

## MCP tools

MCP servers are configured alongside the policy via `tools.mcpServers` (inline) or `tools.mcpConfigPath` (a path to a JSON file). Their tools are always available once the server is declared; the allowlist neither adds nor removes them (and on pi the denylist can't either — see the known limitation above). See [MCP servers](/tools/mcp/) for the server configuration shape.

Core allow/deny policy is configured in JSON; former environment overrides are silently ignored.

## Back-compat: legacy tool names

Most tools were renamed to PascalCase, and the remaining snake_case send/file,
skill and memory spellings continue as deprecated policy-input aliases. The
retired history names are not aliases; see [History](#history). Mono-agent cannot safely rewrite hand-authored deny-lists, so those
entries must not silently stop matching. `telegram_send_document` and
`telegram_send_photo` both map to the single `TelegramSendFile` tool, so a
`disallowedTools` entry for either name denies the whole file tool. Canonical
PascalCase names are the only ones registered, emitted, or recommended. See
[Presets & modules](/reference/presets/#back-compat-legacy-tool-names) and the
canonical [deprecation tracker](/reference/deprecations/).

## Programmatic use

The policy is also available as a library for code-defined agents: `createToolPolicy()`, `failClosedToolPolicy()`, `loadToolPolicyFromJsonFile()`, and `toolPolicyToRuntimeOptions()` from `@mono-agent/conversation`. Errors are thrown as `ToolPolicyError` with codes `invalid_tool_policy` and `tool_policy_read_failed`. See [Programmatic API](/programmatic/).


## ProviderUsage

`ProviderUsage` reads Claude, Codex and OpenCode Go subscription quota from this
agent's Pi credentials without changing vendor state or routing. It is available
under allow-all; restrictive policies can allow the bare name or
`mcp__mono-agent-provider-usage__ProviderUsage` / `mcp__mono-agent-provider-usage__*`.
Deny always wins. See [subscription quota tool](/tools/mcp/#providerusage-subscription-quota)
for optional provider filtering, omissions and stale/error semantics.
