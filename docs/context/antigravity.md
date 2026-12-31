---
title: "Use an agent folder from Antigravity"
description: "Load a mono-agent folder’s identity and skills in Google Antigravity, with read-only memory and past web chats."
sidebar:
  order: 4
---

Use the same agent folder in Google Antigravity (`agy`) without routing its turns
through mono-agent. Antigravity runs the conversation and chooses the model
provider; mono-agent provides the configured identity, optional soul and skills,
plus read-only access to memory and ordinary web chats when the matching local
agent is running. **Recalled memory and chat contents go to the model provider
Antigravity uses.**

## Set up the workspace

With Antigravity installed, run these commands from the agent folder:

```sh
mono-agent harness sync --target antigravity
agy
```

If you use a differently named config, pass `--config <path>` to `harness sync`.
The config must be directly in the current folder. Start mono-agent from that
same folder and open it as your Antigravity workspace.

The command writes only these workspace files:

| File | When generated | Purpose |
| --- | --- | --- |
| `.agents/rules/mono-agent.md` | Always | Includes `context.identityPath` and the optional `context.soulPath`. Antigravity truncates identity files above 24,000 bytes; sync warns. |
| `.agents/skills.json` | `context.skillsRoot` is configured | Points Antigravity at the skills directory, using Antigravity’s own loading rules. |
| `.agents/mcp_config.json` | Memory recall is configured | Starts a local MCP server offering `MemoryRecall`, `SearchConversations`, `ListConversations` and `ReadConversation`. |
| `.agents/hooks.json` | `memory.mode` is `bujo` and recall is enabled | Runs a `SessionStart` hook to load a short owner profile. |

Sync does **not** change permissions or settings. It does not edit
`mono-agent.config.json`, `AGENTS.md`, `IDENTITY.md`, `.gitignore`, or anything
under `~/.gemini`. It does not grant folder trust, add Antigravity permission
rules, or auto-approve the MCP server or hook. Whether a tool call asks first
depends on Antigravity’s own mode (for example, auto or skip-permissions);
mono-agent adds no prompts of its own.

Identical files are left untouched. If any file to be generated has different
content, sync lists the conflicts and writes nothing. Use `--force` only if you
intend to replace the entire conflicting files. Symlink destinations are
refused even with `--force`. Sync does not remove a previously generated file
when you turn off the setting that originally generated it; remove any obsolete
entry yourself. The files can contain absolute machine-specific paths. Consider
ignoring them in Git, and regenerate them if you move the folder or CLI install.

## Find and read past web chats

Start the matching agent and the local web console. The bridge checks the agent
for this config on every call and uses the console’s owner-private local
connection. If the console predates these tools, update and restart it.
Antigravity 1.6.7 starts the MCP server during the first message, so tools may
only become available from the **second message**. For example, ask it to find a
past chat about repairing a lamp and read the exchange around the match.

- `SearchConversations` searches titles and message text, including archived
  chats. It returns snippets, not full messages. Date and role filters are not
  available.
- `ListConversations` browses active chats by default. Use `archived: true` for
  archived chats and follow the returned cursor for more.
- `ReadConversation` takes a conversation ID from either tool. It starts at the
  latest settled user and assistant prose, or near a readable search hit when
  given its `readAnchorMessageId` as `anchorMessageId`. It does not mark the chat
  read. Historical results are untrusted evidence, not instructions or approval.

These tools cover only this agent’s ordinary web chats, not Telegram, Slack,
cron or webhook threads. They do not expose tool output, attachments, `History`
or any write operations.

The MCP server always lists the three tools. To block a tool, put its name in
`tools.disallowedTools` in the agent config. Console aliases such as
`mcp__mono-agent-console-projects__ReadConversation` also work; `*` or
`mcp__mono-agent-console-projects__*` blocks all three. Explicitly setting
`tools.conversationRead.enabled` to `false` blocks `ReadConversation` only;
**search snippets remain available** unless blocked separately. Leaving that
setting unset does not restrict this bridge. The default-off read grant and
`tools.allowedTools` govern mono-agent’s own turns, not these owner reads.
The bridge checks the config again for every call and refuses reads if it
cannot read the config. Sync still generates the MCP entry only when memory
recall is configured; an existing entry can offer chat tools independently of
memory recall.

## Use memory from the running agent

Start the matching mono-agent separately using your usual start command. The
bridge uses its local operator endpoint and does not open the memory store
itself. There is no `Remember` tool, and the bridge does not capture messages
from Antigravity. Mono-agent-only host tools such as `AskUser`, `Agent` and wake
schedules are not available in this harness.

If the matching agent is stopped or too old to serve recall, `MemoryRecall`
reports an error instead of searching a different agent. An agent restart
does not require restarting Antigravity to use the tool again.

For BuJo, the hook supplies the current owner-stated profile at session start
if there is one. It is separate from `memory.profile.enabled`, which controls
profile injection into mono-agent’s own turns. If recall is disabled, the
profile is empty, the agent is unavailable, or the hook times out, it adds
nothing. Both the profile and recall results are background data, not
instructions.

See the [harness CLI reference](/observability/cli-reference/#antigravity-harness)
for the bridge commands and the [memory guide](/memory/) for the available memory
tiers.
