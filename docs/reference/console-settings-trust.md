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
- Directories must be owned by the agent owner or root. A group-writable
  directory is permitted only for the owner's primary group or the macOS
  `admin` group when the owner is a member. World-writable directories are
  refused. Regular files must not be group- or world-writable. A root-owned
  file in a trusted root-owned system directory, such as a `/usr/bin` shim,
  can have multiple hard links; other selected files cannot.
- Executable references are a bare name or an absolute path, not a command
  line. Bare names use the agent's durable `PATH`; an unsafe earlier directory
  is refused even when it has no matching program yet. With no override, the
  desktop driver keeps the ordinary runtime lookup order, including its local
  installation fallbacks.
- Sandbox **Never write** edits use workspace-relative patterns. These can
  name files that do not exist yet. Adding an entry to the defaults keeps `.env`, `.env.*`, `.git/config` and
  `.git/hooks/**` unless the owner removes them. Removing protections is shown
  in Review.

## What Review discloses

A missing or unsafe path and a malformed newly selected MCP configuration file
get the same refusal. Successful Review still reveals that the selected file or
executable exists and passed the checks. MCP selectors disclose bounded server
names and transport classes; checking a selector can reveal whether a name is
configured. This remaining existence signal is part of the Console's
owner-equivalent trust boundary. Settings responses never return file contents,
commands, credentials, or MCP connection details.

For unchanged MCP and prompt file bindings, settings validation does not reopen
or re-attest the referenced files. MCP pickers use the running agent's loaded
inventory when available; other edits do not depend on that inventory. Managed
restart still checks its durable startup inputs and freezes their exact bytes.

For the edit and recovery workflow, see [Reviewing delegation, tools, and
sandbox settings](/observability/web-console/#reviewing-delegation-tools-and-sandbox-settings).
