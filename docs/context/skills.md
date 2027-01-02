---
title: "Selected skills"
description: "Load explicit SKILL.md instruction sets into agent context with ordered selection and byte limits."
sidebar:
  order: 2
---

mono-agent loads skill bodies the way it loads identity and soul: explicitly. You name the skills you want inlined, and each is read from `<skillsRoot>/<name>/SKILL.md` and folded into the assembled context. There is **no automatic body selection by description** — the set you list is the set inlined, in order. With index disclosure, other installed skills are discoverable and can be loaded on demand through `ReadSkill`. This page covers `context.skillsRoot`, `context.selectedSkills`, the per-skill byte cap, canonical references, and how the bundled `mono-agent-composer` skill itself is installed or reused.

For how skills sit alongside identity/soul/memory in the final prompt, see [Context assembly](/context/assembly/).

## How selection works

Skills are a `config`-coverage feature. You set a root directory and a list of exact names:

```json
{
  "context": {
    "skillsRoot": "./skills",
    "selectedSkills": ["research", "incident-response"],
    "skillMaxBytes": 48000
  }
}
```

For each entry `name` in `selectedSkills`, mono-agent reads `<skillsRoot>/<name>/SKILL.md`. With the config above it loads `./skills/research/SKILL.md` and `./skills/incident-response/SKILL.md`. Names must match the directory exactly. A missing selected `SKILL.md` surfaces as a load error rather than being silently skipped. The Skill Index separately discovers immediate child directories under `skillsRoot`; in `index` mode, `ReadSkill` can load those indexed bodies on demand even when they are not in `selectedSkills`.

| Key | Purpose | Default | Env var |
| --- | --- | --- | --- |
| `context.skillsRoot` | Directory that contains one subdirectory per skill | — | — |
| `context.selectedSkills` | Exact skill names to load (each `<root>/<name>/SKILL.md`) | `[]` at loader level; init selects only `mono-agent-memory` | — |
| `context.skillMaxBytes` | Per-skill instruction byte cap | `48000` | — |
| `context.skillDisclosure` | Both inline selected bodies; `index` also enables `ReadSkill` | `full`; generated agents use `index` | `MONO_AGENT_SKILL_DISCLOSURE` |

Set `context.selectedSkills` to a JSON array of exact skill names, for example `["research", "incident-response"]`.

The folder convention is part of the standard [agent folder layout](/config/folder-layout/): an optional `skills/` directory holding `<skill-name>/SKILL.md` per selected skill.

## Skills generated with every agent

`mono-agent init` creates versioned project-local skills and selects only memory:

- `mono-agent-memory` explains the built-in memory tiers, prerequisites, and cost/quality tradeoffs. Configuration changes are made by editing `mono-agent.config.json` or `IDENTITY.md`, then running `validate` and restarting.
- `mono-agent-browser` explains shared tabs, isolated sessions and human handoffs. It is installed **unselected**. In the console [ask normally](/observability/chrome-extension/#when-the-agent-uses-a-browser). `$mono-agent-browser` requests the instructions, not access. Neither the file nor the token is required to use browser tools.
- `mono-agent-visuals` holds the design system, the kit and copyable examples for [HTML visuals and other rich replies](/tools/rich-replies/#local-files-inside-a-page): a core for every page and one reference file each for data visuals, infographics, slide decks, lessons and interactive guides. It is installed **unselected**. Ask for `$mono-agent-visuals` to request the guide explicitly; it does not grant file access or enable file publishing.

Generated agents use `skillDisclosure: "index"`. The selected memory body
is inlined. Browser and visual guidance each add an index line and a
`ReadSkill` name, not a workflow in each prompt. The model can load either
body as needed. Full disclosure or denied `ReadSkill` can still show an index
description but cannot load the unselected body. Disabling file, shell or
web actions does not itself disable skill disclosure.

Bundle `2.3.0` adds the visuals guide without changing the existing memory
or browser skill contents; `2.4.0` changes only the visuals guide (sound after
a tap, keeping the screen on), and so does `2.5.0` (fill the width, with no
outer side padding). `2.6.0` splits the visuals guide into a core `SKILL.md`
and five references (`references/data-visual.md`, `infographic.md`,
`deck.md`, `lesson.md` and `interactive-guide.md`), read on demand for one
kind of visual; `--check` names the missing references in an older install
and `--update` adds them and replaces the core. Upgrading binaries alone doesn't change an
existing agent. Check
managed drift in its folder and review before explicitly updating as shown
below. Do this before rerunning init against an older incomplete bundle.
The project updater does not edit your selections, custom skill roots, tool
policy or executable setup. A missing unselected skill isn't a startup error.

Bundle version `2.0.0` retires the former `mono-agent-configure` skill. A stale
selector is reported as nonfatal `waiting` and ignored at startup; unrelated
missing selected skills remain errors. With index disclosure, active selected
skill bodies load in full without `ReadSkill` until the retired selector is
removed. `install-skill --project --check` reports
retired managed, missing, modified, and collision states. Explicit `--update`
removes only a manifest-owned byte-identical legacy file inside the normal
lock/backup/rollback transaction. Modified or unmanaged copies are preserved
and fail closed.

In index mode, the model-facing Skill Index contains names and descriptions but not filesystem paths to each `SKILL.md`. The prompt tells the agent to call `ReadSkill` with the selected name before following that skill, unless those instructions are already in context; ordinary `Read` remains available for supporting files referenced by the loaded instructions. Skill paths remain in host-side context metadata for diagnostics.

The index and its guidance are rebuilt for every turn, so "already in context" is a claim the prompt only makes when it can be true. On a confirmed warm provider session — the case where the earlier turn's `ReadSkill` result may still be in the live transcript — the index adds a line telling the agent to check before loading and not to reload a skill whose complete instructions it can already see. The line is hedged on purpose: a warm session can still be compacted, which may summarize an earlier skill body away. A cold reopen or a stateless run replays history as bounded, explicitly untrusted text in which the skill body is genuinely absent, so the line is withheld entirely and re-loading the skill is correct behaviour rather than a wasted call.

## Canonical skill references

Use an exact `$skill-name` token to explicitly request a skill listed in the current agent's Skill Index. Reference names are case-sensitive and must match `[A-Za-z0-9][A-Za-z0-9_-]*`; for example, `$research` and `$incident-response` are valid. Other dollar-prefixed text remains ordinary user text.

The token is model-visible intent, not a server-side command. Sending a draft that contains `$research` starts the normal turn; the prompt tells the agent to apply the matching instructions already in context or load them through `ReadSkill`. If the instructions are unavailable, the agent must say so rather than improvise them.

The web console derives its picker from the running agent's authoritative skill index:

- **In prompt** means the selected body is already in context.
- **On demand** means index disclosure and `ReadSkill` make the installed body available.
- Unselected full-disclosure skills, skills blocked by tool policy, and names outside the reference grammar are unavailable. They are omitted from autocomplete and shown disabled in the browse view.

Typing `$` filters available skills by exact, prefix, fuzzy-name, and description matches. Choosing a result only inserts the canonical reference at the caret; it never sends the draft. The runtime refreshes its bounded registry snapshot after installed skill files change, so the console does not need a rebuild.

## Supporting files

A bundled project skill can include `references/<slug>.md` beside `SKILL.md`.
The slug uses lowercase letters and digits, with single hyphens between
words. Managed references occupy one directory level, not a nested tree.
`init` writes the whole skill. The index, picker and `ReadSkill` still use only
`SKILL.md`; no reference text is automatically added to the prompt.

For example, a `research` skill could say:

> For the review checklist, use `Read` on `references/review.md` relative to
> this skill's directory (`skills/research/references/review.md` from the
> default workspace).

`ReadSkill` reports the absolute skill directory. The workspace-relative
alternative helps when the body was inlined without that note. `Read` still
needs permission to read the resolved file. The default agent workspace
contains `./skills`. In a separate workspace, a restrictive sandbox can deny
`Read` even when `ReadSkill` succeeds: `context.skillsRoot` does not add a
readable root. Only use references under permitted roots and outside protected
paths, with `Read` enabled.

## Check and update managed files

`skills/.mono-agent-managed.json` records the installed bundle version and
SHA-256 of each managed file. Review drift before applying an update:

```bash
mono-agent install-skill --project --check
mono-agent install-skill --project --update
```

The read-only check and `mono-agent validate` name the affected files and
reasons. `--check --json` keeps one row per skill, with `path` pointing to
`SKILL.md`. An active skill reports its most important issue: `collision`,
`modified`, `missing`, `stale`, then `ready` if all files are current.
A reference no longer in the bundle is stale until its managed copy or its
already-missing file's record is removed. A version change alone doesn't make
unchanged files stale.

`--update` repairs missing files and replaces or removes only copies that
match the ledger. A file at an unrecorded target is a collision even if its
bytes match. Reconcile collisions and modified files manually before retrying.
The updater leaves unrelated files and directories alone. It backs up the old
ledger and changed or removed files under `skills/.mono-agent-backups/<change>/`,
preserving their relative paths. It publishes each file separately and the
ledger last. On a handled failure it rolls back only changes it can still
verify, reporting the backup path if recovery is needed.

Older single-file (v1) ledgers still check cleanly when their files match.
Explicit `--update` migrates the ledger to v2 even if no skill needs rewriting.
Maintenance is forward-only: keep the v1 backup for deliberate recovery with
compatible tooling. Don't use an older binary to repair or downgrade a v2
installation. An invalid, unsupported or newer ledger requires a compatible
binary or a valid backup.

## The per-skill byte cap

`context.skillMaxBytes` bounds how many bytes of each skill body are injected, so a large `SKILL.md` cannot blow out the context window. The default is **48000**; the accepted range is **256 to 1,000,000** bytes.

Truncation is UTF-8-safe: the body is cut at the cap without splitting a multi-byte character, so you never get a corrupted final glyph. The cap applies per skill, not to the combined total — three selected skills can each contribute up to `skillMaxBytes`.

:::tip
Keep each `SKILL.md` well under the cap. If a skill is being truncated, that is a sign its body is too long for an always-on instruction — move the detail into reference files the agent reads on demand rather than relying on it being present every turn.
:::

## Installing the bundled composer skill

mono-agent ships a `mono-agent-composer` skill — the one that knows how to scaffold, validate, and start an agent from a single `mono-agent.config.json`. There are two ways to put it to work.

### Into a coding harness (`cli` coverage)

To make the composer available to Claude Code or Codex on your machine, copy it into the harness skills directory with the CLI:

```bash
mono-agent install-skill --target both
```

`--target` accepts `claude`, `codex`, or `both` (default: `both`). It copies the skill into `~/.claude/skills` and/or `~/.agents/skills`. By default it also pairs the matching `@mono-agent/docs-mcp` version with every selected harness CLI that is available, giving the composer semantic and exact-identifier search over its references and the public documentation. The command refuses to overwrite an existing skill destination unless you pass `--force`:

```bash
mono-agent install-skill --target claude --force
```

Pass `--no-docs-mcp` to install only the skill. That opt-out does not remove an
existing server entry. Unknown MCP configuration using the reserved
`mono-agent-docs` name is never overwritten, including under `--force`, and
project-skill `--check` / `--update` mode never touches harness MCP settings. See
[Documentation MCP companion](/tools/documentation-mcp/) for the search contract,
manual registration, and diagnostics.

This is for *authoring* agents from your IDE/CLI — it is unrelated to what a running agent loads at turn time.

### As a selected skill for your agent

If you instead want a running agent to have the composer's knowledge in its own context, treat it like any other selected skill: point `skillsRoot` at the package's bundled skills directory and select it by name.

```json
{
  "context": {
    "skillsRoot": "packages/app/skills",
    "selectedSkills": ["mono-agent-composer"]
  }
}
```

That loads `packages/app/skills/mono-agent-composer/SKILL.md`. Use the path to wherever the `@mono-agent/app` package is resolved in your project.

## Skills are not tools

:::note
A selected skill is *instruction text* added to the prompt — it shapes how the agent reasons and which workflows it follows. It does not, by itself, grant the agent any new capabilities to execute. Tool availability is governed separately by the [tool policy](/tools/policy/) and [MCP servers](/tools/mcp/). A skill can tell the agent to use a tool, but the tool must also be allowed.
:::

## Programmatic use

The selection model above is the supported `config` surface. If you are composing the context layer in code rather than via `mono-agent.config.json`, the same `skillsRoot` / `selectedSkills` / `skillMaxBytes` inputs are wired through the host — see [Programmatic composition](/programmatic/composition/).
