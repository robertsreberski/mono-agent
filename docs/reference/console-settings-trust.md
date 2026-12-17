---
title: "Console settings path trust"
description: "Explain how Capabilities Review checks file and executable bindings without exposing their contents."
---

Capabilities is an owner-equivalent Console surface, not a way to share partial
access to an agent. The settings editor checks new or changed file and program
bindings in the agent process before issuing a save receipt; it checks them
again at publication. The Console never runs a selected program in Review.

## Paths and executables

- A symlink is allowed only if its owner, the directories enclosing it, and its
  canonical target all meet the trust checks. The check records the link chain
  and reads the regular target without following a final link. Files in newly
  selected bindings are bounded and checked before and after the read.
- Directories must be owned by the agent owner or root and must not be
  world-writable. On macOS, a selected binding may pass through a group-writable
  directory only for the `admin` group and only if the owner is a member.
  Another admin account (or malware running as that account) can plant a file
  in such a directory without a password. Do not select programs or files from
  these directories unless you trust the administrators on that Mac.
- On other POSIX hosts, a group-writable directory must belong to a proven
  user-private primary group: the group has the same name as the owner and no
  other primary or supplementary members. Review refuses this exception if
  account lookup is not demonstrably local and complete. Regular files must not
  be group- or world-writable. A root-owned file in a trusted root-owned system
  directory, such as a `/usr/bin` shim, can have multiple hard links; other
  selected files cannot.
- Executable references are a bare name or an absolute path, not a command
  line. Bare names use the agent's durable `PATH`; an unsafe earlier directory
  is refused even when it has no matching program yet. For skipped PATH
  entries only, Review allows group-writable root-owned macOS `wheel` or
  `daemon` directories in the canonical system cryptex search tree. The
  `/private/var/run` parent qualifies only when entering that tree. That
  exception does not apply to the selected program. Review checks the
  entire search sequence again before issuing evidence, and guarded Save
  or restore recomputes that evidence before replacing the config. With no override, the
  desktop driver keeps the ordinary runtime lookup order, including its local
  installation fallbacks. For browser rendering, Review checks the executable
  when it is changed or newly activated, and never starts the browser. For a
  bare name, Review and `Browser` select the first `PATH` entry with that
  name; a dangling, non-executable or unsafe entry is refused
  instead of a later one. This one field also accepts the npm global install
  layout described in [Chrome extension](../observability/chrome-extension.md#check-the-selected-agent),
  whose package executable has one proven second hard link. Windows cannot
  attest browser command edits in the Console.
- Sandbox **Never write** accepts absolute or workspace-relative patterns,
  including paths that do not exist yet. Review removes trailing slashes and
  flags invalid patterns at the field. Adding an entry to the defaults keeps
  `.env`, `.env.*`, `.git/config` and `.git/hooks/**` unless the owner removes
  them. Removing protections is shown in Review.

### Browser command changes

**Use default** removes a valid `tools.web.fetch.browserCommand` override.
Typing `agent-browser` explicitly disables the app's own copy. A legacy empty
or whitespace-only string in `mono-agent.config.json` still means that
explicit name. Settings treats it as invalid; remove the key in the file to
restore automatic selection. `mono-agent config` and `mono-agent validate`
warn about this case.

When automatic rendering is enabled, changing or removing the command,
including through Undo, requires a fresh check. So does enabling rendering or
changing the workspace while rendering is active. Only after a complete,
trusted service `PATH` search finds no entry can the agent verify its own
copy for an omitted command. A separate console or CLI restore cannot use
its own installation as evidence for another agent. If the search or the
copy changes between Review and Save, review again. A changed active browser
binding requires a separate restart; Review does not launch the CLI.

## What Review discloses

A missing or unsafe path and a malformed newly selected MCP configuration file
get the same refusal. Successful Review of a newly selected or changed binding
reveals that the file or executable exists and passed the checks. MCP selectors disclose bounded server
names and transport classes; checking a selector can reveal whether a name is
configured. This remaining existence signal is part of the Console's
owner-equivalent trust boundary. Settings responses can show configured executable references (a name or an
absolute path), but do not return file contents, command arguments,
credentials, or MCP connection details.

For unchanged MCP and prompt file bindings, settings validation does not reopen
or re-attest the referenced files. MCP pickers use the running agent's loaded
inventory when available; other edits do not depend on that inventory. Managed
restart still checks its durable startup inputs and freezes their exact bytes.

Background work settings (Settings → Subagents) are reviewed from the saved
file's actual protection before and after the change, including storage kept
from earlier runs. Review says when native protection becomes required for job
storage, when it is removed, and when the JSON-only trusted-host posture comes
into force. It reports the number of retained storage folders, never their
paths, and never starts or probes the sandbox engine. An agent or console that
doesn't offer these settings can't read or change them: its Undo or managed
restore of a change that touches them is refused, and no console path writes
or restores `processJobs.unsafeAllowUnprotectedState`.

A role with [explicit choices](../runtime/tools-and-guards.md#one-role-with-explicit-model-choices)
(`model: "@choices"`) uses the exact aliases it lists, or all current and
future named Approved models with `modelChoices: "@all"`. Review discloses the
ongoing authorization even when today's aliases would not change. An all-model
role can use the first Antigravity model you approve, without a profile edit;
Review discloses the Google data boundary and rechecks instruction file trust.
An exact list still requires explicit sharing consent to add a CLI alias. A
plain native profile does not gain any external access.

Older consoles cannot edit or activate hidden all-model roles or undo their
configuration changes. Offline managed recovery affecting these roles remains
owner-terminal only. Review native permissions as well as the external mode.
On the same source, another model can see the full retained transcript and tool
context. On a source change, the new session gets only the new task, the
explicit handoff and the role instructions, not the earlier transcript.
Antigravity runs with its own permissions and can access eligible working-folder
contents. Disabling telemetry does not stop Google from processing the work.

Routing a saved profile through Antigravity CLI (including `@antigravity-cli`), or
widening its Antigravity mode (read only, then accept edits, then auto, then
skip permissions), is its own Review effect: Google's agent works with its own
tools and your Antigravity permission rules in its working folder and
receives the profile's instructions and tasks under your Google account.
Choosing skip permissions is a separate, high-risk Review effect. Changing a
profile's Antigravity models or its default, or the approved
Antigravity models in Approved models is reviewed as a model change. A fixed
selection or role default cannot be stranded. Removing a non-default choice
from an all-model role is a reviewed change; it never retargets a live child. Opening a saved Antigravity choice or
switching the model picker to **Antigravity** automatically lists models
when needed. A listing can also be refreshed manually. The agent opens and
closes a telemetry-disabled ACP session without a prompt. The picker can
retry transient failures while open. Results are untrusted suggestions, not
approved until you add a model and save. The `agy` executable and
the folders its children may work in (`subagents.antigravity`) are never
editable from the console, and no Undo or managed restore from any console
changes them. Antigravity CLI profiles are their own capability: a console
reads, offers and edits them only when it sends
`X-Mono-Agent-Settings-Antigravity: 2` and the agent's Delegation settings
confirm it, so a console offers the route only to an agent that runs it. A
console without it (including one with the Subagents (Helpers) settings from
before this) sees such profiles as unreadable and cannot add, edit or undo
them; a managed restore that changes them is left to the owner.

For the edit and recovery workflow, see [Reviewing delegation, tools, and
sandbox settings](/observability/web-console/#reviewing-delegation-tools-and-sandbox-settings).
