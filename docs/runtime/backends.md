---
title: "Pi runtime & model references"
description: "How the Pi runtime selects providers and models, the canonical model-reference syntax, and rejected legacy spellings."
sidebar:
  order: 1
---

mono-agent runs only the Pi runtime. Every turn — across Telegram, Slack, webhook, cron, web, or the programmatic API — executes through the Pi SDK provider gateway. There are no alternate runtime bridges, no `sdk`/`cli` execution-mode switch, and no backend dispatch table. You pick a model by setting one config key — `runtime.model` — to a `<provider>:<model>` reference; the Pi runtime resolves the reference to a concrete provider.

Coverage: **config**. Set the model reference in `runtime.model`.

## Model reference grammar

A model reference is a `:`-delimited string. The first colon separates the provider id from the model id:

| Shape | Example |
| --- | --- |
| `<provider>:<model>` | `github-copilot:gpt-4.1` |
| Hyphenated provider id | `openai-codex:gpt-5.6-terra` |
| Local provider | `ollama:gemma4:31b` |

Only the **first** colon is significant — model ids may contain slashes and colons (e.g. `openrouter:anthropic/claude-3.5-sonnet`).

### Rejected legacy spellings

These prefixes were removed in 0.21.0 and are hard-rejected with a named replacement:

| Rejected prefix | Replacement |
| --- | --- |
| `codex:<model>` | `openai-codex:<model>` (via Pi) |
| `claude:<model>` | `anthropic:<model>` (via Pi) |
| `claude-code:<model>` | `anthropic:<model>` (via Pi) |
| `codex-cli:<model>` | `openai-codex:<model>` (via Pi) |
| `acp:<model>` | The ACP client runtime backend was removed; use Pi directly |
| `vercel:<provider>:<model>` | `<provider>:<model>` |
| `opencode:<provider>:<model>` | `<provider>:<model>` (the inner pair; a plain `opencode:<model>` stays valid) |

A leading `pi:` prefix is silently canonicalized away (`pi:openai-codex:gpt-5.6-terra` loads as `openai-codex:gpt-5.6-terra`) — the `pi:` is not part of the provider id. Tier aliases (`haiku`, `sonnet`, `opus`) are rejected; use an exact model id.

The replacement is named in the message every operator surface prints — `mono-agent doctor`, `mono-agent validate`, `mono-agent config`, per-trigger override checks and the startup error alike — with the offending value quoted back:

```text
runtime.model `codex:gpt-5.6-terra` is not a valid runtime model reference:
codex is no longer a runtime backend; use openai-codex:gpt-5.6-terra
```

The message names the source you actually edit. A value from
`mono-agent.config.json` is attributed to its JSON path, as above; the same value
supplied through the environment is attributed to the variable instead:

```text
runtime.model `codex:gpt-5.6-terra` is not a valid runtime model reference:
codex is no longer a runtime backend; use openai-codex:gpt-5.6-terra
```

The quoted value is bounded and rendered on one line, so an over-long or
newline-bearing value cannot flood the output or forge a second diagnostic line.

`openai-codex` is a different auth store from the removed `codex` bridge, so applying that replacement is a deliberate choice, not a rename.
The same checks apply to `runtime.model`, `runtime.fallbacks[].model`, native
`subagents.models[].model`, an `agent-host` `memory.llm.model`, and per-trigger
`model` overrides.

Note that `openai-codex` and `opencode-go` are **Pi provider ids**, not survivals of the removed bridges. Routes naming them are ordinary Pi routes and keep working.

### What was not removed

Four surfaces share names with the deleted runtime bridges and are unaffected by 0.21.0:

| Surface | Still works |
| --- | --- |
| [ACP **server** bridge](/programmatic/composition/) (`mono-agent bridge acp`) | mono-agent still *serves* ACP to clients. Only the ACP *client* runtime backend was removed. |
| `mono-agent install-skill --target claude\|codex` | Writes managed skills into those tools' directories. |
| [Documentation MCP pairing](/tools/documentation-mcp/) | Pairs the docs MCP with Claude Code and Codex. |
| [Codex web search](/tools/web-research/) (`tools.web.search.backend: "codex"`) | Drives a real `codex app-server` through the extracted client. |

## The Pi runtime

`<provider>:<model>` resolves through the Pi SDK provider gateway, which fronts 15+ providers including `openai`, `openai-codex`, `anthropic`, `github-copilot`, `google`, `opencode-go`, `openrouter`, `ollama`, and `lmstudio`. Subscription/account-backed providers are reachable here, including OpenAI-Codex, Anthropic, GitHub Copilot, and OpenCode-Go.

Pi 1.12.0 lists `anthropic:claude-opus-5-6` and `anthropic:claude-sonnet-5-6`
in guided setup and the web picker. Both accept text and images, with a
1,000,000-token window and up to 128,000 output tokens. Select `low`,
`medium`, `high`, `xhigh`, or `max` effort, or leave it to the provider.
Neither supports `none` or `minimal`. Base input/output rates per million
are $4/$20 for Opus and $2/$10 for Sonnet. Catalog availability does not
establish account access or change your default route. GitHub Copilot's
`github-copilot:claude-opus-5.6` and `github-copilot:claude-sonnet-5.6` use
periods in the version and also offer `minimal` effort.

Pi includes GPT models under both first-party OpenAI providers:
`openai:gpt-6-astra` uses either ChatGPT sign-in or an OpenAI API key, while
`openai-codex:gpt-6-astra` retains its separate legacy Codex subscription sign-in.
Both providers are available in guided setup; choosing a credential does not
change the provider's model catalog or default route. For example, Pi's
`gpt-6.1-sol` effort choices start at `low` on `openai`, while
`openai-codex` also offers `minimal`. Confirm the exact model in your selected
provider's catalog before editing a route.

Pi supplies `gpt-6.2-sol` and `gpt-6.2-astra` natively on `openai`,
`openai-codex` and `github-copilot`. Existing OpenAI and Codex routes retain
pricing and `context1M` eligibility. Sol costs $2/$10 and Astra $8/$40 per million
input/output tokens; above 272K prompt tokens, input/cache rates double and
output is 1.5x for the whole request.

Pi supplies `openai:gpt-6.3-astra` and `openai-codex:gpt-6.3-astra`
natively, with the same effort levels as GPT-6.2 Astra on each provider (no
`none`), a 272K window with `context1M` eligibility, $8/$40 pricing with the
same long-prompt tier, and the same sign-in. The routes appear in the web
picker and guided setup and pass `doctor`/`validate`. Pi also lists
`azure:gpt-6.3-astra` and `github-copilot:gpt-6.3-astra`. Copilot offers
`low` through `max` and uses its native 1,050,000-token context without
`context1M`.

OpenCode Go offers these routes with text and image input through Pi:

| Model route | Effort levels | Context / maximum output tokens |
| --- | --- | --- |
| `opencode-go:glm-5.4` | `low`, `high`, `max` | 1,000,000 / 131,072 |
| `opencode-go:minimax-m4` | `none`, `minimal`, `low`, `medium`, `high` | 1,000,000 / 262,144 |
| `opencode-go:kimi-k3.2-flash` | `low`, `high`, `max` | 1,048,576 / 1,048,576 |
| `opencode-go:subq-savant-1.4` | `low`, `high`, `max` | 4,194,304 / 4,194,304 |
| `opencode-go:subq-savant-1.5` | `low`, `high`, `max` | 4,194,304 / 4,194,304 |

MiniMax M4 uses Anthropic Messages; if an existing route selects `xhigh` or
`max`, choose `high` instead. OpenCode Go's SubQ Savant routes use OpenAI
Responses without explicit prompt-cache keys or extended cache retention.
Output allowances fit within the remaining context, and Pi chat does not
currently expose PDF input.

**SubQ Savant is now paid.** Pi removed `subq-savant-1.4-free` from both
`opencode-go` and `opencode`. Run `mono-agent doctor` and update primary,
fallback and allowlist entries explicitly. Mono-agent does not redirect the
free ID. The catalog rates for 1.4 and 1.5 are $0.10 input, $0.01 cached
input and $0.50 output per million tokens. Neither offers zero data retention:
OpenCode says requests are kept for 30 days, longer if flagged for safety
review, and are not used for training.

Gemini 4 Neon is available through `google:gemini-4-neon` (Google AI Studio's
Gemini API) or `github-copilot:gemini-4-neon` (depending on Copilot account
access). Both offer a 1,048,576-token context, 65,536-token maximum output and
`low`, `medium`, `high`, and `xhigh` effort. To authenticate Google, run `mono-agent auth login google` for a masked key prompt or supply
`GEMINI_API_KEY` in the agent environment. This route does not use Google OAuth.

```json
{
  "runtime": {
    "model": "github-copilot:gpt-4.1",
    "effort": "high"
  }
}
```

Self-hosted and local providers used via `<provider>:<model>` are declared in the `providers` map (the legacy `providers.local[]` array still loads) — see [Local providers](/runtime/local-providers/). Zero-config autodiscovery finds `ollama` (localhost:11434) and `lmstudio` (localhost:1234) for the catalog, but running one still needs a declared entry; see [Providers](/runtime/providers/).

## Provider credentials

Pi credentials are resolved from the auth store at `providers.piAuthPath` (default `~/.pi/agent/auth.json`). OAuth/account-backed providers (Anthropic, GitHub Copilot, OpenAI Codex, and ChatGPT on `openai`) are authenticated through `mono-agent auth login <provider>`. `openai` also accepts a stored API key or `OPENAI_API_KEY`; OpenCode-Go uses `OPENCODE_API_KEY` or a stored key. Local providers may declare `apiKeyEnv` for their own credentials. See [Providers](/runtime/providers/) for the full credential reference.

## How routing works

The Pi runtime resolves a `<provider>:<model>` reference by matching the provider id against:

1. Providers declared in the `providers` map — one key per provider id, plus legacy `providers.local[]` entries (explicit)
2. Pi built-in providers (bundled catalog)

If no match is found, the runtime rejects the route with a repair message suggesting a `providers` config entry.

Zero-config autodiscovery of `ollama` and `lmstudio` is a third source for *route admission and the model catalog*, not for execution: it lets an undeclared local route load and be picked, but the turn itself still needs a declared entry — `"providers": { "ollama": {} }` — to get an endpoint. See [Providers](/runtime/providers/#zero-config-local-autodiscovery).

## Fallback chains

`runtime.fallbacks` takes an ordered, uncapped list of `{ model, effort? }` routes tried on retryable provider/auth failures. Omitted effort means the route's provider default. Every fallback route uses the same Pi runtime — there is no cross-runtime safety concern, and no per-route sandbox guarantee to record. Every route keeps the same mono-agent tool policy and the one configured `sandbox` block; `mono-agent status` and `mono-agent validate` report that one effective state for the agent, not one per route. Unsupported capabilities skip a route rather than being silently removed. The primary's first attempt can reuse its provider session; retries and backups are stateless. A retry/backup answer rotates a coordinated durable epoch, so the next turn cold-reseeds. On warm failover the stateless attempt has the current message and bounded failed-attempt snapshot, without earlier conversation history; see [Fallback chain](/runtime/fallback/).

```json
{
  "runtime": {
    "model": "openai-codex:gpt-5.6-terra",
    "effort": "high",
    "fallbacks": [
      { "model": "openai-codex:gpt-5.6-sol", "effort": "xhigh" },
      { "model": "ollama:gemma4:31b" }
    ]
  }
}
```

Env: `MONO_AGENT_FALLBACKS_JSON`. CLI: repeat `--fallback <ref>` and optionally follow each with `--fallback-effort <provider-default|level>`. `runtime.fallbackModels`, `MONO_AGENT_FALLBACK_MODELS` and the CLI `--fallback-models` flag were all retired. See [Fallback & failover](/runtime/fallback/) for router behavior and the failover report.

## Related

- [Providers](/runtime/providers/) — declaring providers, zero-config autodiscovery, and credential resolution.
- [Local providers](/runtime/local-providers/) — declaring Ollama / LM Studio / OpenAI-compatible providers.
- [Execution, effort & permissions](/runtime/execution-effort-permissions/) — explicit effort, tool approvals, and sandbox controls.
- [Fallback & failover](/runtime/fallback/) — ordered backup models.
- [Sessions & concurrency](/runtime/sessions-concurrency/) — continuous vs per-message sessions and resume.
- [Operational environment variables](/config/env-vars/) — secret references and process plumbing.
