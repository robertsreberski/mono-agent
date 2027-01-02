# Feature Coverage

Every framework capability and how a composed agent reaches it. This table is the **authoritative, exhaustive** answer to "can the config do X?" — answer from it, do not grep the `@mono-agent` package source to confirm. `config` = declarable in `mono-agent.config.json`; config fields may be JSON-only. Environment-variable overrides are optional: only fields with a documented `MONO_AGENT_*` mapping accept one, so consult the generated config reference's `Env override` column (`--` means none, as for `channels.plugins`) instead of inferring one. `cli` = a `mono-agent` CLI flag/command, `auto` = always on when the app runs, `code` = programmatic escape hatch only, `dev` = development/test tooling. A capability that is absent here, or marked `code`, is not reachable through config — that is the answer, not a cue to read source. The final column maps config-bearing rows back to the repo's canonical registry; multiple ids in one row are an intentional aggregation. The repo's `docs/reference/feature-registry.md` (framework checkout only) and the documentation site at <https://docs.mono-agent.dev/> are longer-form human-facing mirrors of this same table.

The default configured agent may also advertise the operator-only v1
`contextImport` capability. It is not a config toggle and must be detected from
`GET /v1/info`; `historyAppend`/`deliverVerbatim` is a separate legacy surface
and is not evidence of import support. Import performs no cron or model turn and
accepts at most 32 KiB of decoded UTF-8 text with a source-qualified 512-byte
idempotency key and a 4096-byte conversation id.

Detect `contextFork` v1 separately. This operator-only capability runs one
tools-disabled summary request over committed history and seeds an empty child
without changing the parent. It has no config toggle and transfers no authority.

Pi lists `anthropic:claude-opus-5-6` and `anthropic:claude-sonnet-5-6`
natively with a 1M context window and `low`, `medium`, `high`, `xhigh`, or
`max` effort (no `none` or `minimal`). `github-copilot:claude-opus-5.6` and
`github-copilot:claude-sonnet-5.6` also offer `minimal`.

Pi lists GPT-6.2 Sol and Astra natively on OpenAI, OpenAI Codex and
GitHub Copilot. Pi also lists `openai:gpt-6.3-astra` and
`openai-codex:gpt-6.3-astra` natively with GPT-6.2 Astra's efforts, window,
pricing and `context1M` eligibility. `github-copilot:gpt-6.3-astra` has a
native 1,050,000-token window without that opt-in. Gemini 4 Neon is available as `google:gemini-4-neon` (Google
AI Studio key via `GEMINI_API_KEY` or the Pi auth store) and
`github-copilot:gemini-4-neon` (Copilot account access). Both routes offer
`low`, `medium`, `high`, and `xhigh` effort.

Pi supplies `opencode-go:glm-5.4`, `opencode-go:kimi-k3.2-flash`,
`opencode-go:subq-savant-1.4` and `opencode-go:subq-savant-1.5` with `low`,
`high` and `max` effort. `opencode-go:minimax-m4` offers `none`, `minimal`,
`low`, `medium`, and `high`. Both Savant routes are paid and keep
requests for 30 days (no zero data retention). The retired
`subq-savant-1.4-free` ID on `opencode-go` and `opencode` has no alias;
ask the user to select a listed replacement.

## Runtime

| Capability | Coverage | Where | Registry config ids |
| --- | --- | --- | --- |
| Model backends: Pi-only `<provider>:<model>` (OpenAI, OpenAI-Codex, Copilot, Anthropic, OpenRouter, OpenCode-through-Pi, Ollama, LM Studio, ...); a legacy `pi:` prefix is canonicalized away | config | `runtime.model` | `runtime.multi-backend` |
| Configured local peer delegation | config | `peers.<name>.sourceId` maps a named local ACP target; explicitly allow `PeerAgent` in `tools.allowedTools`. `send` uses a caller-bound durable thread; `stop` cancels the active turn. Background requires a wake-capable origin and ProcessJobs; ACP-served calls are foreground only. Peer AskUser is unsupported (`interaction_required`), and peer text is not owner approval | `agent-app.peer-agent` |
| Subagent delegation via the Agent tool | config | Enable `subagents.enabled` and allow `Agent`. See the v2 profile rules below. | `runtime.subagents` |
| Persistent subagent instances | config | `subagents.instances` controls root, live capacity, idle TTL and total child turns. `Agent({persist:true})` creates an instance and `AgentManage` continues or closes it in the same conversation, or cooperatively stops detached work with exclusive `stop:true`; registries and session transcripts survive restarts. Disabling instances preserves stateless Agent. With ProcessJobs on an exact-conversation Pi route, persistent Agent/AgentManage accept background:true, return a durable receipt and wake once; unresolved timeout/cancellation reports childStillBusy:true and retains ownership until actual settlement | `runtime.subagent-instances` |
| Same-model retries before failover | config | `runtime.retry.primaryAttempts` (default 2) gives the primary a second attempt before the chain advances; per-route `runtime.fallbacks[].attempts` opts a backup in. Only transient provider failures retry — context overflow and bad credentials still advance. Set `primaryAttempts` to 1 to disable | `runtime.retry` |
| Backup models on retryable provider failure | config | `runtime.fallbacks[]`, each route owning optional exact effort (omission = provider default) | `runtime.fallback-models` |
| Effort, max turns, workspace | config + cli | `runtime.effort` (`none` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max` / `ultra`; `mono-agent init --effort <level>`). Reasoning-capable models map `ultra` to LOW; models without reasoning use OFF. `max` degrades to `xhigh` unless the resolved model advertises it. `mono-agent doctor` validates effort against the model's advertised levels and warns, naming the nearest supported level, when a configured value is outside that set. Message text never changes effort. `runtime.maxTurns`, `runtime.workspace` | `runtime.effort`, `runtime.max-turns`, `runtime.workspace` |
| OFF-default Web-only durable model switching; requires stopped older writers and consistent backups | config | `runtime.session.modelSwitch.enabled`, `runtime.session.root` | `runtime.web-model-switch` |
| Continuous provider sessions with idle eviction and optional daily rollover | config | `runtime.session.{mode,idleTimeoutMs,rollover,rolloverTimezone,rolloverNotice}` | `runtime.provider-sessions` |
| Per-channel run admission/execution bounds | config | `concurrency.maxConcurrentRuns`, `concurrency.maxPendingRuns` | `runtime.concurrency` |
| Local providers (Ollama / LM Studio / OpenAI-compatible) | config | `providers.<id>.{type,baseUrl,enabled,trustPublicUrl,apiKeyEnv,models,maxAdvertisedModels}`; the legacy `providers.local[]` array is still accepted and migrated on load | `runtime.local-providers` |
| Provider catalog (declares supported providers, widening model selection to each provider's full catalog) | config | the `providers` map, keyed by provider id — `providers.piAuthPath`, `providers.piNative`, and `providers.local` are reserved keys, never provider ids, and `providers.entries` is the resolved in-memory shape, not a JSON key. `ollama` and `lmstudio` are zero-config autodiscovered via localhost; a route naming any other provider that is not a Pi builtin fails config load until the map declares it with a `baseUrl` | `runtime.providers` |
| Pi OAuth/API-key credentials and web-console re-authentication | config + cli + auto | `providers.piAuthPath`; `mono-agent auth login`; Agent settings lists only effective used providers and, when the protected operator capability is present, offers Pi-native GitHub/OpenAI device code, Anthropic redirect/code paste-back, or masked provider prompts through the same owner-only locked/no-clobber Pi-store transaction. Detection and successful live-request verification are separate; no `--device-auth` flag exists and Codex CLI `~/.codex/auth.json` is not covered | `runtime.pi-credentials` |
| Pi-native transport, retry, and durable provider-session tuning (continuous sessions persist to `.mono-agent/sessions` by default; `runtime.session.root: false` keeps them in memory) | config | `providers.piNative.{transport,piMaxRetries,maxRetryDelayMs,requestRetryBudgetMs}`, `runtime.session.root` | `runtime.pi-native-tuning` |
| Anthropic cache retention (default long, short opts out, model-supported, no guaranteed hit; 1h write 2× input, read 0.1×; short write 1.25×) | config | `providers.piNative.cacheRetention` (`MONO_AGENT_PI_CACHE_RETENTION`), short/long, default long overrides ambient Pi retention; verify measurement gates first | `runtime.prompt-cache-retention` |
| Prompt-cache diagnostics (metadata-only request fingerprints in run artifacts, offline token-weighted cache summary) | config | `providers.piNative.promptCacheDiagnostics` (`MONO_AGENT_PI_PROMPT_CACHE_DIAGNOSTICS`), default `false`; summarize with `scripts/summarize-prompt-cache.mjs` | `runtime.prompt-cache-diagnostics` |
| Tool-output bloat guard, cost tracking | auto | built into every run | — |
| Context handling / auto-compaction | config + provider | `runtime.compaction.*` controls adaptive Pi compaction (there are no compaction environment variables). Omitted budgets derive from the active model window, and the proactive trigger is also capped at an absolute `maxInputTokens` ceiling (default 400,000 tokens, `0` disables); reactive recovery re-prompts exactly once only after a verified reduction, and persistent `context_limit` advances to a configured fallback | `runtime.context-compaction` |
| Structured output (JSON schema) | code | harness `runtimeOptions.outputSchema` | — |
| Live input steering | auto + code | built into ordinary Slack and Telegram turns and the web console's single server-authoritative Send path, with exact host-operation ownership, separate native acceptance, exact transcript consumption, uncertainty/no automatic retry, durable UUID receipts, and confirmed safe-preview `Steered` activity; custom hosts use `runtimeOptions.liveInput` | — |
| Tool approval gates (risk tiers, timeouts, always-allow) | code | `createMonoRuntime({ onToolApprovalRequest, ... })` — needs a host UI | — |
| Fully custom runtime | code | `startMonoAgentApp({ runtime })` | — |

## Context, skills, memory

| Capability | Coverage | Where | Registry config ids |
| --- | --- | --- | --- |
| Public name plus identity and optional soul documents; wizard Role has one explicit destination and created/preserved outcome | config + cli | `agent.name`, `context.identityPath`, `context.soulPath`; guided Role is `IDENTITY.md` → `## Role`, and an existing identity is never overwritten | `agent.public-name`, `context.identity`, `context.soul` |
| Selected skills from a skills root | config | `context.skillsRoot`, `context.selectedSkills` | `skills.selected-activation` |
| Generated project skills | config + cli | init selects `mono-agent-memory` (inlined) and installs `mono-agent-browser` and `mono-agent-visuals` (on-demand guidance, not permissions) under `./skills` with `context.skillDisclosure: "index"`; drift and retired-skill migration: `mono-agent install-skill --project --check\|--update` | `app.managed-project-skills` |
| Use an existing agent folder from Antigravity | cli | `mono-agent harness sync --target antigravity` generates workspace identity and skill pointers, plus read-only recall and BuJo session-start context from the matching running agent; no trust/permission changes | — |
| Version-matched semantic documentation companion for the global composer skill | cli + tool | `mono-agent install-skill` pairs `mono-agent-docs` with every available Codex/Claude target by default; `--no-docs-mcp` opts out; `mono_agent_docs` uses `action: "search"` for ranked 2–3k excerpts and `action: "read"` for anchored windows up to 10k, internal-link targets, and exact continuation actions | — |
| Per-skill byte cap | config | `context.skillMaxBytes` | `skills.byte-capping` |
| Conversation history (owner-only durable store) | auto | 64 messages per exact conversation id independent of `runtime.maxTurns`; aggregate defaults 256 MiB / 10,000 conversations / 365 inactive days; staged atomic publication and post-commit pruning; custom store via code | — |
| Lite memory (FTS keyword recall + rapid-log capture; no external deps) | config | `memory.mode: "lite"`, `path`, `maxBytes`, `writeMode` | `memory.lite` |
| Semantic embedding provider selection for Journal/BuJo | config + cli | `memory.embeddings.{provider,endpoint,model,dim,apiKeyEnv}`; guided init supports exclusive Ollama or LM Studio discovery and proof | `memory.embeddings-config` |
| Journal memory (hybrid recall BM25+vector + static canonical salience; needs configured embeddings) | config | `memory.mode: "journal"`, `path`, `memory.embeddings.{provider,endpoint,model,dim,apiKeyEnv}` (`provider: "ollama" \| "lmstudio" \| "openai"`; exclusive, no cross-provider fallback) | `memory.journal` |
| BuJo memory (journal + LLM capture/reconcile ADD/UPDATE/SUPERSEDE/NOOP + entity graph + auto-scheduled consolidation; needs embeddings + an app-level `memory.llm`) | config | `memory.mode: "bujo"`, `path`; selected Ollama/LM Studio/OpenAI embeddings are independent from explicit `memory.llm` with `provider: "ollama"` (`model`, optional `endpoint`) or `provider: "agent-host"` (`model` is a runtime model ref) — see `docs/memory/index.md` | `memory.bujo` |
| BuJo consolidation auto-scheduler (projection-only `index.md` refresh + empty `future-log.md` stub + duplicate-group reporting; in-app, no external cron needed) | config | `memory.consolidation.{enabled,cron}` (five-field UTC, default `0 */2 * * *`, no hashed `H`); env `MONO_AGENT_MEMORY_CONSOLIDATION_CRON`, `MONO_AGENT_MEMORY_CONSOLIDATION_ENABLED` | `memory.bujo-consolidation` |
| Optional BuJo supported intention lifecycle | config | `memory.capture.intentLifecycle` (default off, independent): requires `memory.writeMode: "capture"`; owner-supported intentions reuse note statuses and inclusive `due=` ends. State changes supersede history; omitted ends are not withdrawals and passed dates never imply completion. Tasks remain authoritative in the task app | `memory.intent-lifecycle` |
| Optional BuJo conservative intention expiry | config | `memory.recall.intentExpiry` (default off, independent): automatically exclude all dated and done/dropped notes, including future/ambiguous legacy dates. Reviewed deliberate reads use inclusive ends and retain historical fact-sheet rows. Audit legacy dates with private `memory curate prepare --semantic-review` before enabling; no backfill or persisted marker | `memory.intent-expiry` |
| Optional BuJo model filter for automatic owner recall | config | `memory.recall.filter.model` (agent-host), `.effort` (`none`), `.timeoutMs` (3000, 1–10000). Off by default. Eligible owner turns send the message (up to 1,000 characters), recalled candidates and the previous exchange, when known, to that provider, adding about 1–2 seconds. Deadline/failure keeps score-only recall; a cancelled turn stays cancelled; explicit `MemoryRecall` is unchanged | `memory.recall-filter` |
| Optional BuJo bounded deliberate recency | config | `memory.recall.recency` (default off, independent): at most 0.02 with a 30-day half-life for relevance-qualified deliberate transient event/unlabelled-note hits. Base scores/floors and automatic recall are unchanged; facts/preferences do not decay | `memory.recency` |
| Reviewed BuJo note/event types and labels | cli | `memory curate prepare --semantic-review`: explicit review/apply/restore; no recall-policy switch or invented attribution/dates | — |
| Optional deterministic BuJo owner profile | config + cli | `memory.profile.enabled` (default off): active owner-stated owner facts and agent preferences, ≤600 Unicode code points, embedding-independent. Invocation-confirmed warm suppression; `mono-agent memory profile show [--json]` is read-only | `memory.owner-profile` |
| Memory maintenance CLI | cli | `mono-agent memory <subcommand>` from the agent folder (stats/today/show/search/top/audit/inspect/rebuild/rollback/…). The standalone `memory-bujo <subcommand> <root>` CLI and bin were removed; routine BuJo consolidation runs via the in-app scheduler | — |
| Config-aware memory preview CLI (stats/today/show/search/top plus metadata-only audit; remains available when the live recall tool is disabled; local search warns and falls back to FTS-only when embeddings are down) | cli | `mono-agent memory stats\|today\|show <date>\|search <query>\|top\|audit [--limit <n>] [--json]` | — |
| Memory liveness check (managed tier/provider/model/dimension identity; provider-native typed discovery plus real finite-vector/dimension probe for Ollama or LM Studio; declared auth env; BuJo LLM config + consolidation cadence; no cross-provider fallback) | cli | `mono-agent validate` | — |
| Memory write modes and per-turn BuJo capture | config | `memory.writeMode`: `disabled`, `append-host-summary`, or `capture`; capture requires `memory.mode: "bujo"` | `memory.write-mode`, `memory.per-turn-capture` |
| Optional BuJo capture focus, label-kind filter and trigger switches | config | `memory.capture.focus` (bounded operator guidance), `memory.capture.only` (host-accepted `fact`, `preference`, `lesson` subset), and `memory.capture.cron: false` / `memory.capture.webhook: false` (skip automatic admission and audit for the respective host-identified trigger). If Remember is enabled, the host gives per-turn manual-write guidance; unset keeps existing capture and explicit `Remember` writes are unaffected | `memory.capture-focus` |
| Auto-provisioned targeted read-only `MemoryRecall` tool exposed for every configured memory backend; no chat LLM | config | `config.memory.recallTool.enabled` (`MONO_AGENT_MEMORY_RECALL_TOOL_ENABLED`, default on; explicit false opts out of both explicit memory-read tools) | `memory.recall-tool` |
| Scoped retained history | app | History requires said/tools/runs scope; no flag or aliases. Whole-tool grants/denies cover host-supported scopes. Stale soul references fail validation; tool stays parent-only | `runtime.continuity` |
| Branch a web chat | app | `CreateChildConversation` can start autonomous work via `initialMessage` on an owner turn; a wake holds it for Start. `ListChildConversations` includes bounded previews without the wider read opt-in. Parent web chats only; normal tool policy applies. | — |
| Read another web chat | config | Default-off `tools.conversationRead.enabled: true` plus `ReadConversation` policy; verified owner web only. Page completed same-agent prose, including archived chats and assistant wake replies, without tools/run evidence. No memory prerequisite. | `web.cross-conversation-read` |
| Dated conversation evidence via existing `SearchConversations` | config | `tools.conversationSearch.datedSnippets: true`, local BuJo only; verified owner web capability, inclusive UTC message-date and role filters, bounded plain snippets and console links. Default off; legacy/UI/Telegram unchanged; rich Telegram calls return `conversation_search_unavailable` | `web.dated-conversation-search` |
| Bounded `MemoryJournal` broad chronological retrieval over curated canonical local memory; Lite/Journal/BuJo only; no embedding/chat call | config + auto | Shares `memory.recallTool.enabled`; restrictive `tools.allowedTools` must name `MemoryJournal` (or its canonical MCP name/server wildcard), deny wins | `memory.journal-browse` |
| Agent-callable `Remember` tool that durably stores one explicitly stated fact; deterministic, append-only, no chat LLM; bujo backend and writable stores only; allowlist-gated and rejects credential-bearing text | config | `config.memory.rememberTool.enabled` (`MONO_AGENT_MEMORY_REMEMBER_TOOL_ENABLED`, default on for the bujo backend; explicit false opts out); a restrictive `tools.allowedTools` must name `Remember` | `memory.remember-tool` |
| In-app memory LLM call timeout | config | `memory.llm.timeoutMs` (`MONO_AGENT_MEMORY_LLM_TIMEOUT_MS`, default 60000) | `memory.llm-timeout` |

## Tools, MCP, sandbox

| Capability | Coverage | Where | Registry config ids |
| --- | --- | --- | --- |
| Allow-all tool policy (omitted / `["*"]` = all tools; `[]` = none) | config | default `tools.allowedTools`; the harness no-policy safety net is `failClosedToolPolicy()` | `tool-policy.allow-all` |
| Built-in tool allow/deny lists (deny wins, even under allow-all; pi doesn't deny external MCP tools) | config | `tools.allowedTools`, `tools.disallowedTools`; managed built-ins are Read/Write/Edit/Glob/Grep/Exec/Bash/NodeRepl/WebFetch/WebSearch | `tool-policy.allowlist`, `tool-policy.denylist`, `runtime.builtin-tools` |
| Additional managed file-tool roots while process sandboxing is off | config | `tools.filesystem.readableRoots` adds roots for Read/Glob/Grep; `tools.filesystem.writableRoots` adds roots for Write/Edit and also makes them readable. Lexical and realpath containment reject traversal and symlink escapes. Native sandbox roots remain authoritative when enabled; these fields do not constrain shell command contents | `tool-policy.filesystem-roots` |
| Pi-native Exec/Bash background process jobs with exact-thread wake | config + cli + auto | `processJobs.*` opts in (default off; unsupported on Windows). Only controller-ready exact Slack, Telegram, and web-console turns gain optional `background`; request lineage diagnostics remain visible at exhaustion (default depth 4, cap 64). Background-only `wake_on_completion` defaults true; explicit false keeps terminal card updates without a wake. Exact sentinel-only replies suppress delivery; narration and rich content stay visible. Ambiguous wake receipts are unknown and never auto-replayed. Host-owned queue/runtime/output/depth/retention caps, owner-private records, inherited POSIX process groups, restart interruption, unforgeable-depth normal-tool wakes, Slack/Telegram same-message lifecycle updates, fail-closed live store health, `mono-agent jobs list\|get\|cancel`, and durable web cards are built in. Busy pre-turn wake admission remains pending without consuming its retry budget. JSON-only `unsafeAllowUnprotectedState` is an explicit sandbox-off/all-Pi trusted-host posture: it suppresses ProcessJobs and clear-sessions SRT while retaining registry, lease, private-root, and provider-zero route invariants, and warns that ProcessJobs state plus the operator secret are model-accessible. Commands that daemonize into another group or session are unsupported | `agent-app.process-jobs` |
| Local-first public-web research | config + auto | `tools.web.coordination: "host"` shares private admission/cooldown/quota state across agents under one OS user (default `process`); `mono-agent web-control status` inspects it. A research `objective` for Parallel, short keyword queries, and WebFetch `start_line`/`max_lines` avoid repeated work; Codex keeps a 10% quota reserve. `tools.web.search.maxRequestsPerRun` defaults to four actual provider requests per logical run, with cache/coalescing/cooldown/quota skips free. `tools.web.search.backend`, provider-scoped `searxng.endpoint` / `ollama.*`, and `codex.model` select strict providers or public no-credentials fallbacks; the default explicit chain is Parallel → local Ollama; keyless engines and native Node local search are opt-in, and `auto` is removed. Local search needs no endpoint or service; retired Hound endpoint fields/environment variables must be removed, and the `hound` provider value is a migration error. Where Codex already has a ChatGPT sign-in, prefer `["parallel", "codex"]` to handle anonymous Parallel lockouts (which can last about an hour); this is not the framework default. Parallel and Codex treat `country` as advisory. A rate-limited provider is deferred for the run; do not retry to wait out a cooldown. `tools.web.fetch.provider` defaults to local, with optional Parallel extraction; local extraction performs no robots preflight; search/fetch `parallel.apiKeyEnv` names an optional credential variable. `tools.web.fetch.{render,browserCommand}` keeps deterministic static extraction as the default and optionally enables isolated agent-browser rendering; leave the command absent for service `PATH` first, then the app’s verified optional CLI only on a complete miss; `render: "always"` is an explicit browser-first tool call under an `auto` config ceiling, and transient-fetch retry behavior is automatic rather than config-bearing | `runtime.web-research` |
| Local desktop computer use via separately installed cua-driver; external MCP policy, operator-owned permissions | config | `tools.computerUse.backend`, `tools.computerUse.command` | `tool-policy.computer-use` |
| MCP servers (stdio/sse/http) from a JSON file | config | `tools.mcpConfigPath` | `tool-policy.mcp-servers` |
| Generated reply files and Pi-native MCP Apps | config + auto | `artifacts.replyFiles.inline` defaults on when `*` is allowed and not denied. `![Title](tmp/file.ext)` in a finished answer publishes a confined file for in-place display or download on web and native upload on Slack/Telegram. MCP Apps appear only when every configured runtime route supports the Pi-owned bridge, and render only in the hardened web console. Web-only `SuggestReplies` supplies non-blocking final-reply choices, including web-bound job wakes; clicks append to the web composer without sending. Files, Apps and choices share a 20-part run cap; retention follows `artifacts.retention.maxAgeDays` | `agent-app.rich-replies` |
| Durable origin-bound continuations for trusted stdio/loopback-HTTP MCP services | config + auto | `tools.continuationServers` + `continuations.*`; interactive claims pin a bounded immutable origin snapshot before commit, exact rollover buckets are preserved, v3 state is restart-safe, and unavailable/legacy snapshots use a fixed zero-model fallback | `agent-app.durable-continuations` |
| Adapter-derived send tools for enabled Slack/Telegram adapters | config | auto-available under allow-all once the channel is enabled; a **specific** `tools.allowedTools` must include `SlackSendMessage` / `TelegramSendMessage`; valid `slack.*` / `telegram.*` config and existing adapter allowlists provide credentials and destination bounds; confirmed message posts are idempotently recorded in destination history | `agent-app.adapter-send-tools` |
| Interaction bridge for adapter-send history, structured blocking asks, and MCP progress | config + auto | `interaction.bridge.{host,port}`, `interaction.askUser.timeoutMs` (default 600000; `null` disables automatic expiry), `interaction.progress.enabled`; env `MONO_AGENT_INTERACTION_BRIDGE_HOST`, `MONO_AGENT_INTERACTION_BRIDGE_PORT`, `MONO_AGENT_ASK_USER_TIMEOUT_MS` (`none` disables automatic expiry), `MONO_AGENT_PROGRESS_ENABLED`. It auto-starts for configured Slack/Telegram send tools, when `AskUser` is allowed, when an `interaction` block or interaction env override is configured, or when `interaction.progress.enabled` resolves true and `tools.mcpRequestContextServers` names at least one opted project stdio MCP server. AskUser presents all questions together on web and sequential native controls on Slack/Telegram. | `interaction.bridge` |
| Sandbox on/off + srt engine (Pi-owned tools) | config | `sandbox.mode` | `sandbox.mode` |
| Network policy (none/localhost/allowlist/all) | config | `sandbox.network.{mode,allowlist}` | `sandbox.network-policy` |
| Filesystem scopes (readable/writable roots, deny-write globs) | config | `sandbox.readableRoots`, `sandbox.writableRoots`, `sandbox.denyWrite` | `sandbox.filesystem-scopes` |
| Fallback behavior when srt is unavailable | config | `sandbox.fallback`, `sandbox.unsafeAllowHostProcess` | `sandbox.fallback` |
| Request-scoped policies only tighten, never widen | auto | harness merge | — |

## Channels

| Capability | Coverage | Where | Registry config ids |
| --- | --- | --- | --- |
| Webhook (sync/async HTTP invoke + status polling + optional bearer) | config | `webhook` section; `apiKey` protects invoke/status and is required with non-loopback opt-in; endpoint overrides at `webhook.endpoints[].{model,effort,maxRunMs}`; endpoint `maxRunMs` wins over the `webhook.maxRunMs` fallback and `0` disables that endpoint watchdog | `webhook.http-invoke`, `webhook.run-watchdog` |
| OpenAI-compatible API (/v1/models, /v1/chat/completions, SSE, bearer) | config | `openaiApi` section; sampling fields remain request metadata, while non-default values are ignored with a `runtime_warning` and runtime config stays authoritative | `openai-api.chat-completions` |
| Telegram long polling, chat allowlist, and group trigger boundary | config | `telegram` section; `telegram.groupMode` (`any`, `mention`, or `listen`), per-forum-topic `telegram.topics[]`, and `telegram.stripMentionText` | `telegram.long-polling` |
| Telegram runtime/command/reaction/button/file interactivity | config + code | built-in per-chat `/model` and `/effort` use configured primary/fallback models (no Telegram config key); `telegram.commands[]`, `telegram.reactions`, `telegram.quietHours`; `AskUser`, non-blocking `TelegramSendMessage.reply_options`, and `TelegramSendFile` | `telegram.interactive` |
| Telegram forum topics as web-console projects | config | JSON-only `telegram.projects.enabled` (needs the web console); topic projects with shared context per turn, console project tools on human Telegram turns, `projectId` on `TelegramSendMessage`/`TelegramSendFile` | `telegram.projects` |
| Telegram inbound audio transcription | config | `telegram.transcription.{endpoint,model,language,timeoutMs}`; opt-in OpenAI-compatible transcription endpoint for voice notes, audio files, and round-video attachments | `telegram.transcription` |
| Slack (Socket Mode, channel allowlist, mention handling, native runtime controls) | config + code | `slack` section; optional `slack.unfurlLinks` / `slack.unfurlMedia` control native agent message previews while omission preserves Slack defaults; built-in Block Kit controls use configured primary/fallback choices through DM-wide/thread-local `@agent /model` and `@agent /effort`, plus channel-wide workspace commands `/<bot>-model` and `/<bot>-effort` derived from `auth.test.user` (Slack app registration + `commands` scope; no mono-agent config key) | `slack.socket-mode` |
| Slack speaker names (who sent each turn) | config | `slack.resolveUserNames` (default `true`) resolves the sender's display name and handle via `users.info`; requires the `users:read` bot scope; best-effort, so a missing scope leaves turns unnamed instead of failing them; the resolved name is durable (stored turn + memory label) | `slack.speaker-names` |
| Surface awareness (which channel/DM the turn is in) | config | Always on for Slack and Telegram: the Session block states the surface kind, its id, and the per-message character budget. `slack.resolveChannelNames` (default `true`) adds the Slack channel NAME via `conversations.info` and requires `channels:read`/`groups:read`; best-effort, so a missing scope leaves the surface named by kind and id. Surface ids are model-visible by design — pair with an explicit `slack.allowedChannelIds` allowlist if `SlackSendMessage` is enabled. Interactive web-console turns are told which console they are on and given the thread's own conversation id verbatim (`web:<threadId>`), so an agent can quote it to host-side tools and operator commands that bind background work (process jobs, task records) to that exact thread; cron/webhook/API turns still disclose nothing | `channels.surface-awareness` |
| Slack thread/channel turn context (what was said before the agent was triggered) | config | `slack.threadContext.{enabled,maxMessages,requestLimit,timeoutMs,includeBotMessages}`, defaults `true`/`15`/`15`/`4000`/`true`; reads `conversations.replies` in a thread and `conversations.history` otherwise; requires `channels:history` / `groups:history` / `im:history` / `mpim:history`; one request per turn with a per-channel rate-limit breaker; best-effort, so a missing scope or rate limit sends no transcript instead of failing the turn | `slack.thread-context` |
| Slack global/message shortcuts | config | `slack.shortcuts[]: {callbackId, prompt, channelId?, ackText?, threadReply?}`; JSON-only | `slack.shortcuts` |
| Slack App Home actions | config | `slack.homeTab: {enabled?, headerText?, buttons?:[{actionId, label, prompt, channelId?, ackText?, threadReply?}]}`; `enabled` defaults to `false`, `buttons` defaults to `[]`; JSON-only | `slack.app-home` |
| External channel plugins | config | `channels.plugins[]: { package, id?, label?, config? }`; package must export `createChannelDriver(options)` or a default driver factory | `channel.plugins` |
| WhatsApp (Baileys, QR login, group mention/any triggers) | config | `channels.plugins[].package: "@mono-agent/channel-whatsapp"` plus plugin `config.{enabled,allowedChatJids,allowAllChats,groupMode,botJids,mentionTextAliases,stripMentionText}` | `whatsapp.baileys` |
| Facebook Messenger (signed Meta webhook + Send API, PSID allowlist) | config | `channels.plugins[].package: "@mono-agent/channel-messenger"` plus plugin `config.{enabled,allowedUserIds,allowAllUsers,host,port,webhookPath,apiVersion,allowNonLoopback,proactiveMessagingType,proactiveTag}`; the three credentials are environment-only and rejected in JSON — `MONO_AGENT_MESSENGER_PAGE_ACCESS_TOKEN`, `MONO_AGENT_MESSENGER_APP_SECRET`, `MONO_AGENT_MESSENGER_VERIFY_TOKEN` | `messenger.graph` |
| A2A provider (Agent Card, JSON-RPC + REST, streaming, bearer, configurable request-body limit, opt-in durable dispatch identity) | config | `channels.plugins[].package: "@mono-agent/channel-a2a"` plus plugin `config.provider` (including `maxRequestBytes` and `idempotency.{namespace,stateDir,retentionMs,maxRecords}`), `config.agent`, `config.skill`; `config.enabled` is canonical | `a2a.provider` |
| A2A consumer settings (remote agent URLs, timeouts) and calls | config + code | same A2A plugin entry's `config.consumer`; calls via `sendA2AMessage({ idempotencyKey })` or `createA2AConsumerResponder({ idempotencyKeyForRequest })` | `a2a.consumer` |
| Operator stream endpoint (legacy `tui` protocol id) | config | `tui.{enabled,host,port,basePath,allowNonLoopback}`; default on, loopback; `/v1/info` capability-gates exact AskUser and agent-owned cron routes without changing wire schema 1 | `tui.stream-endpoint` |
| Cron jobs (five-field expressions, timezones, stable job-id-seeded `H`; app pins overlap to skip) | config + code | `cron.jobs[]`, including per-job `model` / `effort`; single-job `MONO_AGENT_CRON_*`, or one markdown file per job in `cron.dir` / `MONO_AGENT_CRON_DIR` (default `cron/`); `cron.operatorActions.enabled` / `MONO_AGENT_CRON_OPERATOR_ACTIONS_ENABLED` opt in to authenticated, confirmed, idempotent run-now and runtime enable controls (default off; never rewrites config); queue/replace controls are programmatic-only `startCronAdapter` options | `cron.scheduled-prompts` |
| Cron per-run watchdog | config + code | `cron.jobs[].maxRunMs` or `maxRunMs` frontmatter; programmatic adapter fallback via `startCronAdapter({ maxRunMs })` | `cron.run-watchdog` |
| Cron preflight gate (deterministic argv evaluated before the responder; `run:false` skips the firing, every failure fails open) | config + code | `cron.jobs[].preflight` (explicit argv; frontmatter takes one single-line JSON array) and `cron.jobs[].preflightTimeoutMs` / `MONO_AGENT_CRON_PREFLIGHT_TIMEOUT_MS` (default 5000, cap 60000), single-job `MONO_AGENT_CRON_PREFLIGHT_JSON`; programmatic `startCronAdapter({ preflight, onPreflight })` | `cron.preflight-gate` |
| Per-request runtime model and effort overrides | config + code | `cron.jobs[].{model,effort}`; `webhook.endpoints[].{model,effort}` plus request body `{model,effort}` (request wins); Telegram `/model` and `/effort`; Slack Block Kit selectors through thread-local `@agent /model` / `@agent /effort` and channel-wide `/<bot>-model` / `/<bot>-effort`, all over configured primary/fallback models. Model-only turns inherit effort per route: primary = `runtime.effort`, configured fallback = its pinned effort or provider default, other advertised model = `runtime.effort` only when admitted | `runtime.per-trigger-model` |
| Native final-answer notification for cron/webhook | config | Per job/endpoint `notify`; explicit `notifyConversationId` wins, otherwise inference occurs only with exactly one notify-capable Telegram/Slack/Messenger candidate. With 0 or 2+ candidates delivery is skipped with a warning. Artifact-derived candidates use a 30-second post-scan cache. Telegram/Slack/Messenger artifact commits invalidate it immediately; runs using default synthetic `cron:`/`webhook:` ids do not. Other artifact changes appear after expiry and the next scan. Cron model-exhaustion notices require an explicit `notifyConversationId` and never infer; `notifyFailureCooldownHours` rate-limits them. | `channel.native-notify` |
| Channel message texts / stream tuning (welcome, debounce, ...) | code | channel driver overrides | — |
| Custom transports | config + code | implement `ChannelDriver` and expose it through `channels.plugins[]`, or pass it via `startMonoAgentApp({ drivers })` | `channel.custom` |

## Observability, operator surfaces, composition

| Capability | Coverage | Where | Registry config ids |
| --- | --- | --- | --- |
| JSONL run artifacts (events + summaries; strings capped; non-numeric values under sensitive-looking object keys are redacted; numeric values under matched keys are retained; retained free text is scanned for a closed set of high-confidence credential shapes) | config | `artifacts.dir`, `artifacts.retention`, `artifacts.memoryRetention` | `observability.jsonl-artifacts` |
| Trace-source registry (heartbeat manifests `mono-agent status` reads) | config | `traceability.{registryDir,sourceId,sourceLabel,heartbeatMs,staleAfterMs,globalDiscovery}` | `observability.trace-registry` |
| Operator console (persistent live chat, attachments, thinking/tool insight, and authenticated agent routes) | cli | `mono-agent web`; agents serve the compatibility-id `tui` stream endpoint by default (`tui.enabled`, loopback); `mono-agent jobs` uses a separate owner capability | — |
| Always-on multi-agent web console (persistent conversations and same-thread quotes, one server-authoritative UUID-bearing Send path with durable receipt lookup and explicit Close if unsent, agent-maintained semantic titles with permanent manual-rename precedence, durable process-job cards, live active-agent skill discovery with canonical `$skill-name` insertion, fixed compact/expanded rail, separate Chats and overview-backed Automations navigation, offline-agent filtering that always preserves pinned/selected agents, durable Web Push, exact structured AskUser reconciliation, stable read-only per-cron channels with bounded keyset history, attachments, per-conversation model/effort selection, SQLite-persisted per-agent defaults for new web conversations with one-click config revert, per-run requested/attempted/executed route and effective-effort attribution including nested subagents, remembered process-job revival selection, reasoning/tools, hidden telemetry-backed cumulative context usage, cancellation) | cli | `mono-agent web start\|stop\|restart\|status\|logs\|run`; Automations lists every agent-scoped overview job independently of the loaded Chats page and opens the stable `/agents/:sourceId/cron/:jobId` history route; saved snapshots stay visibly stale/read-only, next-run is live-authority-only, and truncated historical coverage is disclosed. Chats remains mixed and server-paginated until a server-side scoped follow-up. Confirmed cron mutations remain outside the list and require `cron.operatorActions.enabled`; process-job cards are source/thread-bound and update through the owner-authenticated operator proxy without a live browser; standalone process-job wake turns re-read the thread snapshot while an active Web Send targets the exact owned run or visibly queues on an older operator; fallback reasons and retries are bounded/sanitized before browser projection; skill autocomplete/browse reads the running agent's bounded registry and never sends on selection; bare `mono-agent web` is read-only status/help; a fresh install binds `127.0.0.1:5050`, `--host <addr>` widens explicitly, an installed service keeps its published bind, and `--share-tailnet` (macOS managed start/restart) publishes an owned Tailscale route while existing owned routes are re-verified; `--theme` selects the shell and `--name <label>` replaces the hostname-derived PWA/tab/rail label on start/restart/run, `--name -` restores the hostname default, and managed selections are persisted; package `@mono-agent/web`; no app authentication, so LAN/Tailnet reachability is the access boundary | — |
| Web recorded-audio attachments (+ → Record audio → Stop → ordinary Send, optionally with text/files) | config + code | Owner-private web-root `voice.json`: `transcription.{endpoint,model,language?,timeoutMs?}`; typed embedding `CreateWebServiceOptions.voice`, not an agent config field. Disabled by default; local OpenAI-compatible service/proxy, no cloud fallback; normal staged/committed audio retention; no fixed duration cutoff, 10 MiB or stricter remaining attachment byte/count limits. See [web voice messages](#web-voice-messages). | `web.voice-messages` |
| Setup presets (saved answer-sets: generate config + `.env.example` + checklist) | cli | `mono-agent presets list\|show <id>`, `mono-agent init --preset <id> --yes` (the `recipes` command and `--recipe` alias were removed) | — |
| Interactive setup wizard (preset/custom; exact `IDENTITY.md` → `## Role` prompt/outcome; walks name/Role → model/effort/fallbacks → optional-capabilities gate for channels/memory → capability details → tools → sandbox → creation review; declining the gate still runs the tool framing, the sandbox choice, and the default-No high-risk confirmation; Journal/BuJo explicitly choose Ollama or LM Studio service root/model/dimension/optional auth env using typed discovery and a real probe; macOS starts the background agent and prints the browser handoff `status` → `mono-agent web run --loopback` → `http://127.0.0.1:5050`) | cli | `mono-agent init` (no flags, on a TTY; `setup` alias); manual embedding entry still requires readiness probe; flags/non-TTY stay scaffold-only; unsupported platforms use manual configuration/foreground start plus the same browser console | — |
| Tools reporting + no-tools guardrail (allow-all → `All tools allowed`; explicit empty `allowedTools: []` → `waiting`; unknown-tool "did you mean"; send-tool/channel cross-checks) | cli | part of `mono-agent validate`/`doctor`; the wizard's tools step | — |
| Resolved config view (every field tagged env/json/default) | cli | `mono-agent config` | — |
| Scaffold / validate / start / install-skill | cli | `mono-agent init [--model <ref>] [--fallback <ref> [--fallback-effort <provider-default\|level>]]... [--effort <level>] [--auth]\|validate [--consumer <path>]\|config\|presets\|start\|install-skill [--target claude\|codex\|both] [--force] [--no-docs-mcp]`; the legacy CLI `--fallback-models <csv>` flag was removed (JSON/env compat inputs remain) | — |
| Preset capability check (selected preset live?) | cli | `mono-agent validate --preset <id>` | — |
| `.env` auto-loading | cli | automatic; `--env-file <path>` | — |
| Explicit failure objects (no fake success) | auto | harness | — |
| Per-request runtime options, custom memory/history stores | code | `createConfiguredAgentResponder` options | — |
| Multi-agent delegation (`AskCollaborator` loopback MCP tool) | code | `@mono-agent/orchestrator` | — |

Prompt-cache diagnostics: set `providers.piNative.promptCacheDiagnostics` (default
`false`) or `MONO_AGENT_PI_PROMPT_CACHE_DIAGNOSTICS` to retain metadata-only request
fingerprints in existing run artifacts. Use the framework script
`scripts/summarize-prompt-cache.mjs` for token-weighted cache ratios and fingerprint
changes; see [measurement](https://docs.mono-agent.dev/runtime/prompt-cache-measurement/).


Use `subagents.definitions: { "version": 2, "profiles": [] }` and named
`subagents.models` rows with a native or Antigravity CLI harness. Profiles
need exactly one of `prompt` or `promptPath`. Select aliases or use
`models: "all"` (including future shared approvals). Set `native.allowedTools`
to narrow a native profile's access. With indexed skills, `ReadSkill` is
supplied separately; never add it to `native.allowedTools`. Children do not
receive `Agent`, `AskUser` or channel-send tools. `maxConcurrent` and
`maxPerTurn` default to 5 and 20 respectively. Edit profiles and approvals
in Settings → Subagents. Explain
that approving Antigravity can send tasks, instructions and files to Google.
The default follows the parent's current model unless set to a selected alias.
Start read-only; `edit`, `auto` and `unrestricted` need explicit review. Never
change CLI permissions to make a task pass. Inline helpers use shared native
approvals only. Use `mono-agent config migrate --dry-run` for older configs.
Only `tools` requires an authored `systemPrompt`.


Persistent in-process helpers use `Agent({persist: true, id?})` followed by
`AgentManage({id, message?, close?, stop?})`. Use `stop:true` alone for a queued/running
detached turn; only a proven `resumable:true` receipt allows ordinary continuation
or close. `stop_requested` preserves busy ownership; no live steering, rollback
or force-kill is implied. Allow both tool names. With subagents enabled,
`subagents.instances.enabled` defaults true; `root` defaults beside artifacts,
`maxPerConversation` defaults 8, `idleTtlMs` defaults one day, and `maxTurns`
defaults 60 child turns. Ordinary failed children (foreground or detached) can continue the same native
context only after native certification, true settlement and ownership release:
inspect, verify partial effects, then ack one continuation (also `background:true`
for detached recovery). Lost/unknown continuity still requires close/create;
only certified timeouts allow ordinary-message recovery without ack. Child runs
forward configured provider retry/transport policy, preserving explicit zero.
`subagents.providerRetryBudgetMs` defaults to 120000 ms (integer 0–180000) per
assistant request on Anthropic, OpenAI Responses and Codex; 0 restores legacy.
Inherited `providers.piNative.piMaxRetries:0` disables both retry kinds. Parent
turns independently use `providers.piNative.requestRetryBudgetMs` with the same
default/range and zero opt-out; Bedrock keeps AWS retry ownership. Ordinary throttling stays on short
header-aware retries; outages share one pre/post-generation recovery window,
never replaying tools. This is not a hard timeout and resends can duplicate
provider billing. Exhaustion reports bounded attributed phase/count/time/cause
facts, not process-wide transport correlation.
Registries and session transcripts survive restarts and are
removed by `restart --clear-sessions`. Instances are conversation-scoped and
serialized; cross-conversation reuse is unsupported. With ProcessJobs enabled,
persistent Agent/AgentManage can detach with `background: true`. Native child
turns default to four hours, overridden by `subagents.timeoutMs` or the profile's
`timeoutMs` (which takes precedence). When `processJobs.maxRuntimeMs` is omitted,
detached native jobs get that turn budget plus settlement; an explicit value
still caps all jobs. Setup and settlement can shorten the turn. Every child's
foreground Bash/Exec ceiling is bounded by `subagents.commandTimeoutMs` (positive
integer ms, default 1800000): detached children clamp it to remaining job runtime
at child-run setup; foreground children clamp it to remaining turn time minus a
settlement reserve (10% for short turns, at most 15 seconds). The child timer,
parent abort, and job deadline (when detached) can stop commands sooner. This
does not extend the whole-child `subagents.timeoutMs` or job budget. Child-owned
background commands remain unsupported; parent turns and NodeRepl keep their
120-second caps.
Disabling instances preserves stateless `Agent`.
Detached recovery acknowledgement is exact-request, single-use and available
only for proven retained context. Private registry failures are reported without
paths and do not consume the acknowledgement. A failed acknowledged `close:true`
continuation preserves the instance and pending question. `mono-agent doctor`
reports only bounded path-free retained, unresolved and owner-unavailable counts;
it does not perform live child discovery.

### Persistent child questions

Persistent native children receive `AskParent({question, options?})` automatically.
It stores the question and ends the turn. Persistent Antigravity children with
`edit`, `auto` or `unrestricted` access get `ask_parent` unless any saved CLI
rule denies MCP. The host offers only that tool and saves the question at
successful settlement. Global or profile `AskParent` denies disable either path.
`Agent`/`AgentManage` return successful `awaiting_reply` with question
details. Reply via ordinary `AgentManage({id, message})` in the same session.
Failed answers retain the question; success clears it; another question replaces
it. The Session envelope exposes bounded pending questions after restart.
Parent/stateless runs have no AskParent, and children cannot use AskUser or
channel sends. There is no separate config key. Detached questions wake the parent.


### Subscription usage (Claude, Codex, OpenCode Go, GitHub Copilot)

The app automatically exposes `ProviderUsage` on policy-permitted turns and
usage meters under matching provider-auth rows in Agent settings. Only providers
activated by this agent’s enabled `providers` declarations or effective model
routes (primary, fallbacks, continuity upkeep, agent-host memory and capture
models, enabled subagents, and enabled cron/webhook overrides) qualify; credentials alone do not activate
a provider. Declaring a provider does not add it to failover.
It reads usable credentials in `providers.piAuthPath`:
Claude/Codex OAuth, OpenCode Go's static key, or GitHub Copilot OAuth/API key.
Copilot OAuth uses GitHub's device token in `refresh`, never inference `access`;
inference expiry/rotation does not refresh or invalidate quota usage. Copilot
rejections never invoke the resolver or retry. Only absent Pi Copilot entries
allow local github.com editor/GitHub CLI discovery, without Pi auth evidence.
Unusable Pi entries, malformed hosts and enterprise accounts omit usage rather
than falling back to a different account. No new config, external MCP declaration or consumer auth store is
needed. A restrictive allowlist must include `ProviderUsage`; the namespaced
`mcp__mono-agent-provider-usage__ProviderUsage` and server wildcard aliases also
work, with deny winning. Optional `provider` filters `anthropic`, `openai-codex`, `opencode-go`, `github-copilot` or `antigravity`. Antigravity appears only while enabled subagents approve an Antigravity CLI model; its windows come from `agy usage --json`.
Snapshots are secret-free, five-minute cached vendor percentages/reset times,
not local costs; stale/error data is explicitly labelled and absent credentials
are omitted. Retained usage successes provide weaker **Credential OK** evidence,
not inference/model entitlement or live **OK**; final auth rejections show
**Needs action**. Evidence is fenced against credential replacement and adds no
extra vendor calls. No quota purchases or routing decisions are performed.
Both surfaces also report a constant-rate burn projection anchored at each
measurement: per-window pace (1 = on track to consume the window by its reset),
a projected run-out with its lead time before the reset only when ahead of
pace, a neutral unused-share note when clearly under pace, and
`ahead`/`unsustainable` (1.5x and above) warnings — an extrapolation, not a
forecast. Meters add an on-track tick and a pace chip.


### BuJo intentions and deliberate recency

Default-off, independent `memory.capture.intentLifecycle` keeps only supported
owner intentions as notes, mapping planned/pending/done/abandoned to existing
statuses and inclusive ends to `due=`; state changes supersede, never infer
completion from dates. Tasks remain authoritative in the task app.
`memory.recall.intentExpiry` excludes all dated and done/dropped notes from
automatic context, including unexpired and ambiguous legacy dates. Review legacy
dates with private curate before enabling deliberate inclusive-end currentness;
there is no backfill or persisted marker. `memory.recall.recency` ranks qualified
deliberate transient hits with a bounded 30-day half-life term, never decaying
facts/preferences or changing automatic scores. All require BuJo; capture also
requires `writeMode: "capture"`. Do not enable without reviewed coverage/usefulness.

## Web model changes are not fallback retries

`runtime.session.modelSwitch.enabled` is OFF by default. Web-only durable model
changes require continuous sessions and `runtime.session.root`.
Stop all older writers and back up consistent host/native roots first;
rollback restores those backups. Only persisted Web inbound message IDs authorize
switch/summary work; pending messages are not replayed. This does not enable native
switching on fallback routes, TUI/ACP requests or subagents. See the session-switch
section in the runtime sessions documentation for limits and billing behavior.

Long-context compaction uses independent `runtime.compaction.effort` (`auto`),
not conversation effort. `failureCooldownMs` defaults to 900000 (0 disables
unchanged-failure suppression). `summaryMaxTokens` is the combined text target;
adaptive thinking has separately accounted bounded headroom. Context-limit
fallback skips known too-small windows. Compaction costs, even rejected summary
requests with usage, are included in the run total and shown separately in web.

### Retained conversation evidence

`runtime.session.continuity.enabled` defaults to true. Set false to opt out
with legacy paths (no participant, sidecar probe or v3 upgrade). It retains
sanitized evidence and portable
summaries in the existing sidecar for scoped `History` search/get;
capture alone does not add a ledger, automatic recall or tool-result clearing. No memory
backend or durable provider-session root is required. Stop older writers and
back up the canonical history and sidecar before the first enabled start
upgrades v2 to v3 in place. Older binaries refuse it; rollback requires the
pre-upgrade backup.
Disabling capture retains doctor, stats and purge access, not the History `said` scope; rollback requires a consistent backup.
Records are at most 1 MiB and retrieval chunks at most 8192 UTF-8 bytes, with
explicit retained-text digests/redaction/truncation. Pins do not expire; quota
exhaustion reports degraded continuity. Reset/clear-sessions remove this evidence.

Explicit `runtime.session.continuity.upkeep.enabled` and `ledgerEnabled` remain
OFF by default. Upkeep adds one bounded primary cold-boundary extraction, not
per-message recall. It follows the effective primary conversation model before
fallback unless `upkeep.extractionModel` pins it (pin the previous `runtime.model`
to retain fixed extraction). Private→cloud switches may send about 128k retained
evidence tokens; costs/quota follow the selection. Codex has no wire cap unless
`requireRequestCap` skips it. Native prepared modelSwitch routes run no upkeep;
ordinary non-Web wakes use the configured default, not durable model inheritance.
Model/auth preflight skips before reservation without poisoning later turns.
It scans/ranks retained evidence, greedily fits cited-only
metadata and shares a two-offer ceiling across analysis/reconstruction. Scan
exhaustion makes zero calls. Both switches off keep deterministic packs unchanged.
Ledger interpretation is not owner authority or proof of semantic fulfilment.

## Web voice messages

Ordinary web chat with an updated local agent accepts up to 10 files of any
extension or none, 200 MiB per file and message. This is not a channel config
knob or a provider media limit. Large or opaque inputs arrive as files on disk.

The web console supports disabled-by-default recorded-audio attachments. Use
**+** → Record audio → Stop recording to stage a normal removable attachment;
Stop never sends. Keep authored text, quotes and other files, then use ordinary
Send. Only explicitly recorded attachments are automatically transcribed, not
arbitrary uploaded audio. Send captures execution settings, ordered attachment
IDs and attempt UUID before bounded serial transcription and synchronous normal
submission; uncertain retry reuses that exact prepared attempt.

Enable only through owner-private web-root `voice.json`
(`transcription.endpoint`, `model`, optional `language` and bounded `timeoutMs`)
or a typed web-service embedding `voice` override, not an agent config field.
A local OpenAI-compatible service or operator-managed proxy must decode
WebM/MP4/Ogg; there is no cloud fallback, credential integration or transcoding.
HTTPS/localhost and MediaRecorder are required. Recording has no fixed duration
cutoff: 10 MiB or stricter remaining attachment byte/count limits and provider,
transcript, concurrency and preparation deadlines remain. Capture uses a
microphone-level recording pill; stopped audio uses seekable voice-note tiles. Waveform decoding
is eager for local files and visible-dwell-only for remote notes (skipped with
Data Saver), using a bounded queue and compact peak cache; sent transcript captions are presentation-only,
not changes to stored/model-facing text. Audio retains ordinary staging expiry;
sent audio is retained as a committed conversation attachment alongside transcript
text, not just ephemeral transcription bytes.
Bootstrap no longer emits deprecated `voice.maxSeconds` (optional on reads for
older-server compatibility). See
[web voice configuration](../../../../../docs/observability/web-console.md#voice-messages-opt-in).

### Retained-history relevance discovery

When continuity capture and tool policy offer `History`, lexical
queries use bounded relevance discovery, punctuation-only queries use literal
matching, and queryless browsing remains chronological. Matched previews are
incomplete. On `scan_capacity`, use `action: "search"` with `mode: "chronological"` or
get a known ID; absence is not established. Three rounds support search then
batch get then batch continuation for two retained records nominally at most
16 KiB each when each fits two UTF-8-safe 8-KiB chunks; the universal bound is
16,381 bytes. Larger or boundary-split records can need more rounds. Ledger upkeep stays opt-in and
retrieval adds no extraction purchase.

### Optional-feature discovery and console Enable

Capabilities also edits web search/fetch order, browser rendering, provider
rows, model metadata and Pi request options. Changes apply on next start.
After adding a provider, restart before adding a route to it. Use the existing
masked cards for supported web keys and Providers for Pi sign-in; custom
provider keys stay terminal-only and lock endpoint/type changes until detached
and restarted.

The browser's Agent settings → Capabilities shows readiness from agent-side
validation and manual CLI/config steps for memory tiers, built-in channels,
sandbox, MCP/tools and already-enabled tracing. Status reads never write
configuration. Supporting agents offer previewed, confirmed saves for the
listed settings and guided actions for Memory Lite (`memory` block, only when
memory is unconfigured), cron operator controls (`cron.operatorActions.enabled`,
only with valid existing jobs) and subagent delegation (`subagents.enabled`,
plus `Agent` only in a restrictive explicit allowlist). Write-only credential fields store
Telegram, Slack, OpenAI-compatible client-bearer, A2A bearer, Journal/BuJo
embeddings, Parallel and hosted Ollama search secrets in the agent's dotenv;
the Telegram/Slack/OpenAI-compatible saves also set that channel's `enabled`
and, for Telegram/Slack, the entered allowlist. A one-level Undo restores the
exact previous settings file but does not undo credential changes. Saved
settings apply on the next start. Use the config file or CLI for settings the
Console does not edit or when an agent does not report capabilities. There is
no terminal Enable command. Successful guided init offers a consent-first
console handoff (default Not now); flag/non-TTY scaffolding remains unchanged.
Agent-qualified handoff links wait for exact discovery rather than selecting
another agent.

## Console usage analytics

Agent settings and the context popover link to usage analytics: on-demand quota
history, viewer-timezone day buckets, retained conversation token/cost charts and
top conversations/projects, with tables and partial/stale states. No configuration
or background sampler is added. Quota samples are agent/auth-scope private and
credential-free; detected account boundaries do not fragment history on token
refresh. Anthropic account changes cannot be detected. Conversation costs cover
retained web/cron/background messages, not every artifact run; deleting threads
removes their usage. Explicit quota-history clear does not clear conversation costs.
