---
title: "Use an agent folder from Antigravity"
description: "Load a mono-agent folder’s identity and skills in Google Antigravity, with read-only memory from the running local agent."
sidebar:
  order: 4
---

Use the same agent folder in Google Antigravity (`agy`) without routing its turns
through mono-agent. Antigravity runs the conversation and chooses the model
provider; mono-agent provides the configured identity, optional soul and skills,
plus read-only access to memory when the local agent is running.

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
| `.agents/mcp_config.json` | Memory recall is configured | Starts a local MCP server exposing only `MemoryRecall`. |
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

## Use memory from the running agent

Start the matching mono-agent separately using your usual start command. The
bridge uses its local operator endpoint and does not open the memory store
itself. There is no `Remember` tool, and the bridge does not capture messages
from Antigravity. Mono-agent-only host tools such as `AskUser`, `Agent` and wake
schedules are not available in this harness.

Antigravity 1.6.7 starts the MCP server during the first message, so
`MemoryRecall` is available from the **second message**. If the matching agent is
stopped or too old to serve recall, the tool reports an error instead of
searching a different agent. An agent restart does not require restarting
Antigravity to use the tool again.

For BuJo, the hook supplies the current owner-stated profile at session start
if there is one. It is separate from `memory.profile.enabled`, which controls
profile injection into mono-agent’s own turns. If recall is disabled, the
profile is empty, the agent is unavailable, or the hook times out, it adds
nothing. Both the profile and recall results are background data, not
instructions. **Memory supplied to Antigravity can be sent to the model provider
Antigravity uses.**

See the [harness CLI reference](/observability/cli-reference/#antigravity-harness)
for the bridge commands and the [memory guide](/memory/) for the available memory
tiers.
