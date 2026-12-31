# Package Composition Map

Use this map to select the smallest mono-agent package set for a host. Package categories are logical ownership boundaries; the physical workspace layout stays flat under `packages/<package-name>`.

## App Join (default)

`@mono-agent/app` is the config-first host: it loads `mono-agent.config.json`, owns configured runtime/harness/responder/memory composition, and drives every configured channel plus traceability and any configured observability exporters. It ships the `mono-agent` CLI (`init`, `validate`, `start`) and is the only publishable package allowed to compose communication adapters.

```ts
import { startMonoAgentApp } from "@mono-agent/app";

const app = await startMonoAgentApp({ cwd: process.cwd() });
```

Reach below it (the joins that follow) only when config cannot express the host.

## Core Join

Every real host needs these concepts:

| Need | Package | Owns | Does not own |
| --- | --- | --- | --- |
| Shared request/response shape | `@mono-agent/contracts` | `AgentResponder`, request, response, stream, cancellation contracts | Prompt building, runtime execution, transport |
| Core config | `@mono-agent/config` | Runtime, context, memory, tools, artifact, traceability settings | Adapter credentials, chat allowlists |
| Runtime facade | `@mono-agent/turn/host` | Canonical `<provider>:<model>` refs, the Pi backend descriptor, sandbox policy, local provider runtime options | Prompts, adapters, memory |
| Configured responder | `@mono-agent/app` | Turns `MonoAgentConfig` into runtime, memory, harness, and responder | Polling chats, serving APIs, adapter settings |

Minimal local host:

```ts
import { loadMonoAgentConfig } from "@mono-agent/config";
import { createConfiguredAgentResponder } from "@mono-agent/app";

const config = await loadMonoAgentConfig({
  cwd: process.cwd(),
  jsonPath: "./mono-agent.config.json",
});

const responder = await createConfiguredAgentResponder({ config });
```

## Context And Skill Join

Use this path when the agent needs identity, selected skills, history, and optional memory:

| Need | Package | Use |
| --- | --- | --- |
| Prompt assembly | `@mono-agent/conversation` | Load identity/SOUL/skills/history/memory into deterministic prompt context |
| Selected skill bodies | `@mono-agent/conversation` | Load only configured skills from `<skillsRoot>/<name>/SKILL.md` |
| Live operator skill registry | `@mono-agent/app` + `@mono-agent/channel-operator` | Classify installed skills as inlined, on-demand, or unavailable and expose a bounded memory-only snapshot for console discovery |
| Memory substrate (schema, migrations, FTS+vector db, RRF) | `@mono-agent/memory/store` | SQLite storage, BM25 FTS, optional vector index, hybrid recall; re-exports `MemoryStore`, `MemoryBlock`, `MemoryCompletedTurn`, and `MemoryCompletedTurnResult` from `@mono-agent/contracts` |
| Memory engine (all tiers: lite/journal/bujo) | `@mono-agent/memory/bujo` | `BujoMemoryStore` — tier-aware: FTS recall (lite), hybrid recall + static salience (journal), LLM capture/reconcile + entity graph + projection-only scheduled consolidation (bujo); all tiers affirm bounded canonical chronological browse |
| Embedding providers | `@mono-agent/memory/search` | Exclusive Ollama/LM Studio/OpenAI embedding providers used by the store subpath for vector recall; `app` owns guided typed discovery and the real readiness probe |
| Composer documentation search + guided reading | `@mono-agent/docs-mcp` (optional plugin) | Exact-version offline hybrid semantic/BM25 `mono_agent_docs` search plus anchored reads, cross-link resolution, and continuation windows over canonical docs and composer references; paired by `mono-agent install-skill`, outside the composed agent's own `mcp.json` |
| Recall tool surface | `@mono-agent/app` (bundled) | Auto-provisions read-only `MemoryRecall` for every configured tier and direct configured responder; automatic/tool recall share the same store and per-turn query cache |
| Chronological journal tool surface | `@mono-agent/app` (bundled) | Auto-provisions policy-gated `MemoryJournal` only for affirmative local Lite/Journal/BuJo capability; strict explicit dates/zone, frozen request snapshots, safe provenance, and no search fallback |

Mono-agent selected skills are not auto-selected by description. The host chooses `context.selectedSkills`, and the harness loads those exact bodies.

## Execution Join

Use `@mono-agent/conversation` directly when a host needs custom prompt/runtime/memory/history/recorder wiring below the config layer. Use `@mono-agent/app` when config-driven composition is enough.

`@mono-agent/conversation` owns:

- loading identity/context files
- loading selected skill bodies
- reading memory blocks
- invoking the runtime
- recording run events and summaries
- appending conversation history
- optionally appending deterministic host summaries to memory
- returning explicit failure objects instead of fake success

## Tools And MCP Join

Use `@mono-agent/conversation` for tool/MCP policy normalization. The **config** default is allow-all (`["*"]`); `createToolPolicy` itself does no defaulting, and the harness's no-policy safety net is `failClosedToolPolicy()` (an empty, fail-closed policy):

The `mono-agent-docs` MCP server paired with this authoring skill is a harness
companion, not an MCP server injected into every composed agent. Add project
MCP servers to the agent's own `mcp.json`; do not copy the documentation server
there unless the resulting agent itself must answer mono-agent framework questions.

`History`, `MemoryJournal`, `SetConversationTitle`, and `SetAgentLogo` are app-owned
request-scoped tools, not entries for `mcp.json`. In the current logical session,
History `tools` searches retained prior-run managed-tool calls/results, `runs`
reads settled runs, and `said` retrieves sanitized conversation text and portable
summaries (including positively finalized current-run evidence) when
`runtime.session.continuity.enabled` is on (the default).
Normal `"*"` policy allows it; a named allowlist must include it and explicit deny
wins. Generated summaries are not owner authority or renewed approval. `SetConversationTitle` appears only for writable interactive web threads;
it keeps automatic semantic titles current, while a user rename permanently
wins. Allow-all exposes eligible tools; a specific allowlist must name each one.
`SetAgentLogo({ path })` sets or replaces this agent’s web console logo only when
asked in an ordinary owner web turn and the console grants access. Use a static
PNG, JPEG or WebP inside the workspace, up to 512 KiB (524288 bytes) and
1024 × 1024 px. It is not a reply presentation tool. Only the operator can
remove a logo in Settings. A restrictive allowlist must name `SetAgentLogo`;
deny wins.
`MemoryJournal` also requires `memory.recallTool.enabled` and an affirmative local
browse capability. See the History section below for host-specific scope support.
To read a different web chat, enable `tools.conversationRead.enabled: true` and
allow `ReadConversation` on the existing `mono-agent-console-projects` server.
Only verified owner web turns can use it, for ordinary same-agent chats
(including archives). Find the bare id by search/list; page prose without
changing the target. No memory backend is required.
`@mono-agent/app` also owns rich reply composition. `![Title](tmp/file.ext)`
in a finished console, Slack or Telegram answer copies a confined file into
owner-private integrity storage. `artifacts.replyFiles.inline` defaults on
when `*` is allowed and not denied. Supported
Pi-native MCP tool results can register their declared MCP App UI resource for
the web console, and because every route is Pi-native the whole fallback chain
carries that bridge. Adapters consume the shared reply-part contract: Slack and
Telegram confirm native uploads, the web serves authorized downloads and
sandboxed Apps, and machine/verbatim adapters preserve answer text when they
cannot represent a part. `SuggestReplies` is a web-only app-owned request-scoped tool for non-blocking
quick reply choices, including web-bound job wakes: 2–8 distinct trimmed
single-line labels, each 1–75 characters. A later call replaces the reply's
choices; one set counts against the shared 20-part budget. Clicking appends
the label to the web composer for the operator to combine or edit before
sending. Use `AskUser` when the current run must wait.
Restrictive `tools.allowedTools` must name `SuggestReplies`; deny wins.

`ProposeRestart` is another app-owned request-scoped
tool, installed only on interactive web turns when the supervised agent's
supervised restart support verifies successfully and tool policy allows it.
Restrictive `tools.allowedTools` must name `ProposeRestart`; its reply part is
only a proposal and requires the operator to confirm in the web console.

These two presentation tools share one description contract in
`src/mcp/reply-presentation.ts`: they attach to the visible reply, the user sees
only normal assistant text (never reasoning). Write the complete answer first,
then call all presentation tools for the reply in one final batch. On Pi,
a successful app-owned presentation-only batch ends the model loop after
the receipts. If no reply text exists, Pi asks
for it once with tools disabled and preserves the parts. Receipts remain factual.

```ts
import { createToolPolicy, toolPolicyToRuntimeOptions } from "@mono-agent/conversation";

const policy = createToolPolicy({
  allowedTools: ["*"],              // ["*"] = all; ["Read","Grep"] = specific; [] = none
  disallowedTools: ["WebFetch"],   // deny wins, even under allow-all
  mcpConfigPath: "./mcp.json",
});

const runtimeOptions = toolPolicyToRuntimeOptions(policy);
```

Match the user's intent: allow-all is the recommended default. Prefer subtracting with `disallowedTools` over hand-curating an allowlist, and only narrow to a specific list when the user asks for it.

## Adapter Join

Communication adapters are edge packages. They accept an `AgentResponder` and own only their transport-specific config and safety rules.

| Surface | Package | First smoke |
| --- | --- | --- |
| Telegram | `@mono-agent/channel-telegram` | Allowed chat receives text, a native reply supplies bounded quoted context, and a generated reply file arrives through `sendDocument` |
| Slack | `@mono-agent/channel-slack` | Allowed channel or DM receives text and a generated reply file through the external upload flow |
| WhatsApp | `@mono-agent/channel-whatsapp` (external channel plugin) | Allowed sender/group trigger produces a reply |
| OpenAI-compatible API | `@mono-agent/channel-openai-api` | `curl /v1/models` and `/v1/chat/completions` |
| Operator endpoint | `@mono-agent/channel-operator` | `mono-agent web`, ACP, and jobs clients connect |
| A2A provider/consumer | `@mono-agent/channel-a2a` (external channel plugin) | Send text to the Agent Card URL |
| Webhook | `@mono-agent/trigger-webhook` | `curl` the configured invocation path (with `Authorization: Bearer ...` when `apiKey` is set) |
| Cron | `@mono-agent/trigger-cron` | One scheduled or manually triggered invocation |

Adapters must not import the harness, runtime adapter, memory package (`@mono-agent/memory` subpaths), or other adapters. `@mono-agent/app` composes them from config; custom app hosts may compose them directly.

## Observability Join

Use:

- `@mono-agent/web` for the assistant-ui always-on browser console (`mono-agent web`): persistent multi-agent conversations and same-thread quotes, fixed compact/expanded agent navigation with offline filtering, separate Chats and overview-backed Automations destinations with stable read-only cron history routes, explicit alive-page/PWA response notifications, device-local file picking, integrity-checked reply downloads, bounded messages-only conversation PDF exports, confirmation-gated MCP Apps in a double-frame sandbox, streamed reasoning/tools, internal telemetry-backed cumulative context usage, cancellation, LAN-default HTTP on port 5050, and conflict-safe optional Tailscale Serve HTTPS. It has no app login; network reachability is the access boundary.
- `@mono-agent/channel-operator` for the loopback NDJSON stream endpoint used by web, ACP, and jobs clients (`tui` remains the compatibility config section and defaults on).
- `@mono-agent/observability` for JSONL event artifacts, summaries, trace-source registration, and provider-neutral `RunExporter` composition. The framework does not bundle a trace exporter.

Traceability is local-first. A running host registers a source manifest; `mono-agent status` reads the trace-source registry to report live sources, and artifacts are keyed by `(sourceId, runId)` so duplicate run ids do not collide. The recorder writes empty events plus a `running` summary at start, schedules bounded checkpoints, and writes a sensitive-key-redacted, credential-scanned, capped terminal snapshot at finish/fail. A crash can still lose an unsaved tail. These local artifacts remain available after the first-party Phoenix/OTLP exporter retirement.

## Multi-Agent Join

Use `@mono-agent/orchestrator` when one runtime should call named collaborator responders through a bounded MCP tool. Keep collaborator selection in the orchestrator layer, not inside A2A. A2A remains direct discovery and text/task communication.

## Runtime Join

Use `@mono-agent/turn/host` unless the host has a custom runtime implementation that already satisfies `MonoRuntimeLike`.

There is one supported model reference family: canonical `<provider>:<model>`,
run Pi-native. Only the first colon is structural, so `ollama:gemma4:31b` is
provider `ollama` and model `gemma4:31b`. `<provider>` is a Pi provider id —
`openai-codex`, `anthropic`, `openai`, `github-copilot`, `openrouter`,
`opencode-go`, or a local/self-hosted id such as `ollama` or `lmstudio`.

A leading `pi:` is canonicalized away, so `pi:ollama:gemma4:31b` still loads —
but emit the canonical form. `codex:`, `claude:`, `claude-code:`, `codex-cli:`,
`acp:`, `vercel:` and the nested `opencode:<provider>:<model>` form were
retired in 0.21.0 and are rejected at load with the replacement named. Tier
aliases (`haiku`, `sonnet`, `opus`) are not model ids; use an exact model id.

Provider credentials belong in the provider/runtime environment, not in committed config.

### History

History is the only app-owned conversation-history tool on `mono-agent-history`.
Required scope is said, tools or runs. No mode flag or alias remains. Allowing
History grants every host-supported scope; denying it blocks the whole tool.
Standalone composition supports said only; the controller supplies route-dependent
scopes. Said requires continuity; tools/runs do not. The default soul and memory
routing use native scoped calls. Custom soul references to removed tools, even
in prose, fail startup/validate; other context files receive doctor warnings.
The tool remains parent-only and is excluded from child suggestions.
