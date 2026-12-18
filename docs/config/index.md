---
title: "Configuration"
description: "Learn how mono-agent loads JSON configuration, applies defaults, activates features, and validates an agent."
sidebar:
  order: 0
---

A mono-agent is declared by `mono-agent.config.json` in its agent folder. Start here for the loading rules and top-level structure. Use the [annotated blueprint](/config/blueprint/) for a broad example and the [generated config reference](/config/reference/) for the complete field list.

## The one config file

The file brings the agent's model routes, context, channels, memory, tools, sandbox, and observability together. In normal CLI use, relative paths resolve from the agent folder. Programmatic callers choose that base with `cwd`.

Scaffold a new agent with the CLI:

```bash
mono-agent init --model openai-codex:gpt-5.6-terra
```

A minimal valid config has exactly two fields:

```json
{
  "runtime": { "model": "openai-codex:gpt-5.6-terra" },
  "context": { "identityPath": "./IDENTITY.md" }
}
```

`runtime.model` is a `<provider>:<model>` reference served by the Pi runtime (`openai-codex:*`, `anthropic:*`, `opencode-go:*`, local providers, and more; a legacy `pi:` prefix is canonicalized away). `context.identityPath` points at the identity markdown. All other fields are optional, but omission does not always mean disabled: the loopback `tui` operator endpoint defaults on, and the interaction bridge can auto-start when its tools are available.

## How configuration is loaded

Core configuration has one precedence order:

1. **`mono-agent.config.json`** — the declared value.
2. **Built-in default** — used when the JSON field is omitted.

Former core `MONO_AGENT_*` configuration variables are silently ignored. The
CLI still loads `.env` for credentials named by `apiKeyEnv`-style JSON fields,
for adapter-owned inputs, and for operational process plumbing. Use
`--env-file <path>` to choose another dotenv file.

See [Operational environment variables](/config/env-vars/) for the remaining
non-core environment contracts.

:::note
The CLI does not watch the file. Run `mono-agent restart` after an edit. An embedded host can instead call `app.applyConfigChange(reason)` explicitly; see [Programmatic composition](/programmatic/).
:::

## Sections at a glance

Each top-level key maps to one capability area. All are optional except the two required fields noted above.

| Section | Purpose | Page |
| --- | --- | --- |
| `agent` | Public display name; never used for paths, service ids, sessions, or provider identity | [Identity & Soul](/context/identity-and-soul/) |
| `runtime` | Model, effort, sessions, fallbacks | [Runtime](/runtime/) |
| `concurrency` | Per-channel admission and provider-execution bounds | [Sessions and concurrency](/runtime/sessions-concurrency/) |
| `providers` | Provider map: local/self-hosted providers, Pi credentials, engine-turn tuning | [Providers](/runtime/providers/), [Local Providers](/runtime/local-providers/) |
| `context` | Identity, soul, selected skills | [Context Assembly](/context/assembly/) |
| `memory` | Tiered memory (lite/journal/bujo), embeddings, consolidation | [Capture & Recall](/memory/capture-and-recall/) |
| `tools` | Allow-all-by-default, runtime-enforced allow/deny policy; MCP servers | [Tool Policy](/tools/policy/), [MCP](/tools/mcp/) |
| `continuations`, `interaction` | Durable asynchronous results, ask-the-user, and progress bridges | [Durable continuations](/tools/durable-continuations/), [Delivery and send tools](/channels/delivery-and-send-tools/) |
| `sandbox` | Filesystem/network sandboxing for runtime commands | [Sandbox](/tools/sandbox/) |
| `artifacts`, `traceability` | JSONL run artifacts and trace registry | [Observability](/observability/) |
| `telegram`, `slack` | Built-in chat channels (opt-in via `enabled`) | [Channels](/channels/) |
| `webhook`, `openaiApi`, `cron` | Built-in HTTP, OpenAI-compatible, and scheduled channels | [Channels](/channels/) |
| `tui` | Default-on loopback operator endpoint | [Operator stream endpoint](/channels/tui/) |
| `channels.plugins[]` | External channel packages such as WhatsApp and A2A | [Write your own channel adapter](/programmatic/custom-channels/) |

Channels start independently. For most channels, omission or `enabled: false` reports `disabled`; the default-on `tui` endpoint reports `disabled` only when explicitly opted out. An enabled channel that lacks required settings reports `waiting_for_config`. A self-recovering transport can temporarily report `degraded` without stopping healthy channels.

## How sections activate

Activation depends on the surface:

- **Core behavior is configured by its block.** `memory`, `sandbox`, `concurrency`, and `observability` take effect when configured. Some supporting blocks, such as `providers`, only matter when another selection uses them.
- **Most external channels are opt-in.** `telegram`, `slack`, `webhook`, and `openaiApi` require `enabled: true`. Cron runs only enabled jobs. Plugin channels require a `channels.plugins[]` entry and follow the plugin's own config contract.
- **The operator endpoint is opt-out.** `tui` defaults to enabled on loopback; set its `enabled` field to `false` to remove it.
- **Host bridges have their own gates.** `continuations` uses its `enabled` flag. Interaction may auto-start from allowed ask tools, explicit interaction settings, or configured progress delivery.

If a channel section seems ignored, check `enabled` first — `mono-agent validate` reports it as `disabled` rather than `waiting`.

## Coverage types

The [Feature Registry](/reference/feature-registry/) tags each capability so you know how to reach it:

| Type | Meaning |
| --- | --- |
| `config` | Declarable in `mono-agent.config.json` |
| `cli` | Reached through a `mono-agent` CLI flag/command |
| `auto` | Always active when the app runs; needs no declaration |
| `code` | Programmatic escape hatch only — intentional |
| `dev` | Development/test tooling, not part of a running agent |

:::tip
A handful of capabilities are `code`-only — for example structured output
schemas, tool approval gates, and custom runtimes/channels. Direct runtime live
input is also a code API, while the managed Slack, Telegram, and web-console
hosts expose it automatically. See [Programmatic
Composition](/programmatic/) and [Live input steering](/programmatic/approval-and-structured-output/#live-input-steering).
:::

## Validate before you run

`mono-agent validate` reports the resolved runtime, provider credentials, context, memory, tools, sandbox, observability, secret placement, and channel state. Exit code 0 means the config is structurally valid; a `waiting` section still needs attention and is not an **Agent ready** result. Duplicate JSON object keys at any depth are an error-level core finding with their path (for example, `processJobs.maxActivePerConversation`); `doctor` reports the same finding. At runtime the loader warns and continues with JSON's last-value-wins behavior, so correct the duplicate and validate before restarting. Static validation does not make a model request. See [CLI reference → validate](/observability/cli-reference/#validate) for the liveness and guided-init distinctions.

```bash
mono-agent validate
mono-agent start     # traceability + every configured channel
```

On `start`, each channel prints its initial state: `running`, `waiting_for_config`, `disabled`, or `failed`. A running transport that later enters self-recovery can report `degraded` until it recovers.

:::note
The **secret placement** section is advisory and non-fatal for adapter credentials. Prefer `apiKeyEnv`-style references for core credentials; adapter warnings name the package-owned variable for secrets such as (`telegram.botToken`, `slack.botToken`/`slack.appToken`, `openaiApi.apiKey`, the A2A plugin bearer tokens). The secret value is never printed, and the warning never blocks `start`. The same warnings are also emitted by `mono-agent config`. Core fields show `[json]` or `[default]`; adapter fields may still show `[env]`.
:::

## Upgrading subagents

A config with `subagents` now needs `definitions: { "version": 2, "profiles": [] }`
even if delegation is disabled. See [profiles and access levels](../runtime/tools-and-guards.md#subagents-agent).
Old native and Antigravity instances close on upgrade. Save any needed results
first. Migration converts config only; it does not drain jobs or move sessions.

1. From the service working directory, use the verified **target** CLI and the
   absolute config path. Migration resolves relative paths from the config
   directory. `--check` exits 0 if current, 1 if conversion is needed, or 2
   if refused. `--dry-run` summarizes new aliases and profiles. Both are
   read-only. Rename v1 aliases `parent`, `agent` or `all` and update their
   references before migrating.
   Add `--json` for a versioned result. A refusal names the field to repair;
   never bypass it by mixing the two config formats. For an old `@agent-default`,
   choose an approved default or remove the default to follow the current parent.
2. In a maintenance window, stop new work, drain children and confirm parent
   notifications. Stop the service using its **current controller**. Stop other
   writers. Back up the stopped state, config, controller and service definitions
   together. Verify the supported controller handoff if changing installations;
   stop here if ownership is uncertain.
3. Run the target migration with `--yes` only after review. It checks the source
   under the Settings lock and saves the original bytes in a private archive
   separate from Undo. Interactive confirmation is also available. If durability
   is unconfirmed, check the file and archive before taking further action.
4. Validate and start with the target CLI. Pass the same `--env-file` to the
   controller, validation and start commands when configured. Confirm the
   running installation, fresh startup snapshot and health.

```bash
"$TARGET" config migrate --config "$CONFIG" --dry-run
# Drain jobs and confirm wakes first.
"$CURRENT" stop --config "$CONFIG"
# Back up the stopped installation and verify the controller handoff.
"$TARGET" config migrate --config "$CONFIG" --yes
"$TARGET" validate --config "$CONFIG"
"$TARGET" start --config "$CONFIG"
```

**Rollback:** do not run the old updater against migrated config. Stop the
candidate and restore the old config bytes and matching controller and service
definitions before restarting the incumbent. Use only a matched, quiescent
state backup or fresh roots. Never resurrect jobs or reuse retired sessions.
If Doctor reports a fenced upgrade, keep the original job store and registry.
Check owner release, command cleanup and parent wake. Missing state does not
prove a job ended. Do not retry the old turn. An unconfirmed foreground turn
keeps its instance id fenced indefinitely. Use a different id for new work.

While an old background job is running or its result publication or owner
release is still pending, you cannot start a new persistent or background
subagent in that conversation, even with a different id. Wait for the job to
finish publishing and confirm release. If release cannot be verified or the
registry is ambiguous, use a new conversation. There is no force reset.

## Related pages

- [Blueprint](/config/blueprint/) — a broad annotated `mono-agent.config.json` example.
- [Generated Config Reference](/config/reference/) — the generated key table and JSON Schema URL.
- [Operational Environment Variables](/config/env-vars/) — secrets and process plumbing.
- [Folder Layout](/config/folder-layout/) — files and directories around the config.
- [Feature Matrix](/reference/feature-matrix/) — canonical capability → config key reference.
