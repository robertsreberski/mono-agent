---
title: "MCP servers"
description: "Attach external Model Context Protocol servers and understand their configuration and policy boundary."
sidebar:
  order: 2
---

This page covers how mono-agent attaches [Model Context Protocol](https://modelcontextprotocol.io) (MCP) servers to your agent through `tools.mcpConfigPath`, how the path is resolved and forwarded to the runtime, and the one rule that surprises people: **external MCP-server tools are not gated by `tools.allowedTools`**. App-owned MCP tools can define a narrower policy boundary; `History`, `MemoryJournal`, `SetConversationTitle`, `Remember`, and the adapter send tools do. Coverage type: `config`.

## What `tools.mcpConfigPath` does

Point `tools.mcpConfigPath` at an `mcp.json` file describing one or more MCP servers (stdio, SSE, or streamable HTTP). The agent gains every tool those servers advertise.

```json
{
  "tools": {
    "allowedTools": ["Read", "Grep"],
    "disallowedTools": ["Bash"],
    "mcpConfigPath": "./mcp.json"
  }
}
```

| Key | Type | Notes |
| --- | --- | --- |
| `tools.mcpConfigPath` | string | Path to an `mcp.json`. Resolved against the workspace, not the config file. |
| `tools.mcpRequestContextServers` | string[] | Opt-in stdio server names that receive trusted per-run producing-conversation, run-id, output-directory, current-request attachment, and scoped progress context. HTTP/SSE and unlisted servers are unchanged. |
| `tools.continuationServers` | string[] | Opt-in stdio or loopback-HTTP server names that receive a host-bound claim capability for durable asynchronous results. Remote HTTP, SSE, and unlisted servers fail closed or remain unchanged. |
| `tools.allowedTools` | string[] | Allowlist for **built-in** runtime tools (`Read`, `Write`, `Edit`, `Glob`, `Grep`, `Exec`, `Bash`, `NodeRepl`, `WebFetch`, `WebSearch`) and policy-gated app-owned tools such as `History`, `MemoryJournal`, `SetConversationTitle`, `Remember`, and adapter send tools. Omit (or `["*"]`) for allow-all; a specific list narrows to those names. Does not affect external MCP-server tools. |
| `tools.disallowedTools` | string[] | Denylist; deny always wins, even under allow-all. Filters built-ins, `ReadSkill`, `History`, `MemoryJournal`, `SetConversationTitle`, `Remember`, and adapter send tools. On the engine-turn runtime it does **not** filter external MCP-server tools (see below). |

Configure MCP paths and server selections in the JSON `tools` block. Reserved runtime `MONO_AGENT_MCP_*` values used by child processes are protocol plumbing, not config.

`mcpConfigPath` resolves against the **workspace** (`runtime.workspace`, default `"."`), so a relative path like `./mcp.json` is read from the same folder the agent operates in. Keep the file beside your `mono-agent.config.json` and reference it relatively for portability.

## Example `mcp.json` (stdio server)

A stdio server is a child process the runtime spawns and talks to over stdin/stdout:

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/data"],
      "env": {
        "LOG_LEVEL": "info"
      }
    }
  }
}
```

SSE and streamable HTTP servers use a `url` instead of `command`/`args`:

```json
{
  "mcpServers": {
    "remote-api": {
      "url": "https://mcp.example.com/sse"
    }
  }
}
```

HTTP/SSE header values in `mcp.json` are literal; mono-agent does not expand
environment references inside them. Do not put credentials in this file,
whether committed or merely untracked. There is currently no credential
indirection for authenticated HTTP/SSE entries, so do not declare one unless a
separate trusted mechanism supplies authentication without putting it in this
file.

Treat every declared stdio server as fully trusted. Environment delivery is
runtime-dependent: some runtimes inherit the full agent process environment,
including unrelated credentials loaded from `.env` or `--env-file`, while
others launch from a restricted safe list. Literal per-server `env` entries are
passed through. Do not rely on inherited variables for credential delivery or
on a restricted runtime for per-server secret isolation.

Run `mono-agent validate` to confirm the file is found; it reports the resolved
`MCP config:` path or an `MCP config file is missing:` warning.

## Trusted request context for a stdio server

An MCP server that owns conversation-scoped data or long-running progress must not
ask the model to supply a chat or conversation id. Opt it in by configured server
name instead:

```json
{
  "tools": {
    "mcpConfigPath": "./.mcp.json",
    "mcpRequestContextServers": ["transcribe"]
  }
}
```

After all static, request, and authoritative tool-policy options are merged,
mono-agent clones the selected stdio spec for that run and overwrites these env
keys with host-owned values:

- `MONO_AGENT_MCP_PRODUCING_CONVERSATION_ID`
- `MONO_AGENT_MCP_PRODUCING_RUN_ID`
- `MONO_AGENT_MCP_RUN_OUTPUT_DIR`
- `MONO_AGENT_MCP_ATTACHMENTS_ROOT`
- `MONO_AGENT_MCP_ALLOWED_ATTACHMENT_PATHS`
- `MONO_AGENT_MCP_ALLOWED_ATTACHMENT_IDENTITIES`
- `MONO_AGENT_INTERACTION_PROGRESS_URL`
- `MONO_AGENT_INTERACTION_PROGRESS_TOKEN`

The output directory is `artifacts/outbound/<run-id>`. It is scratch space for
the current run, not a durable artifact: mono-agent removes the exact directory
object it created only after the runtime and tool clients settle. The attachment
root is canonical. `MONO_AGENT_MCP_ALLOWED_ATTACHMENT_PATHS` is a JSON array of
the exact lexical paths saved successfully from this request. The accompanying
`MONO_AGENT_MCP_ALLOWED_ATTACHMENT_IDENTITIES` value is a JSON array of
`{ "path", "dev", "ino" }` objects captured from each file descriptor after
write and sync. Consumers must require both an allowed path and its matching
device/inode identity before reading. A later turn, another conversation, and
failed saves are never carried over. Authoritative empty arrays are injected
when there are no allowed files.

The progress bearer is valid only for that run and conversation, cannot call ask
routes, and is revoked at cleanup. The bridge revalidates it after reading the
request body, so a post stalled during run cleanup is rejected. `/v1/progress`
derives its destination from the bearer; a submitted `conversationId` cannot
redirect it. Configured spoof values lose to the trusted overlay, the shared MCP
config is not mutated, and the bridge master URL/token are explicitly blanked for
opted project MCPs.

You can also inline servers directly in config via `tools.mcpServers` (an object keyed by server name) instead of a separate file. The file (`mcpConfigPath`) and the inline form (`mcpServers`) carry the same per-server schema.

## Durable continuation context

`tools.continuationServers` is a separate trust decision from `tools.mcpRequestContextServers`. It lets one selected stdio or loopback-HTTP MCP service claim a host-bound continuation during the originating request, then submit an immutable result later. The host retains the channel/thread destination and runs the eventual synthesis and native delivery; the model and A2A payload never receive that routing authority.

```json
{
  "tools": {
    "mcpConfigPath": "./mcp.json",
    "continuationServers": ["work-control"]
  }
}
```

For stdio, mono-agent overwrites `MONO_AGENT_CONTINUATION_CLAIM_URL`, `_TOKEN`, `_FINGERPRINT`, and `_MODE`. For loopback HTTP it overwrites the matching `x-mono-agent-continuation-claim-*` headers. Only `localhost`, `127.0.0.1`, and `::1` HTTP endpoints are supported; selecting SSE or a remote HTTP server raises a capability error before provider work starts.

The claim credential is short-lived and tied to the run, selected server, origin history, physical reply target, and mode. It must be exchanged while the MCP request is active. See [Durable continuations](/tools/durable-continuations/) for configuration, endpoint shapes, retries, named routes, and recovery.

## Runtime support

The Pi runtime **inlines** the servers into the runtime options it passes to the model session: `mcp.json` is read and its `mcpServers` are merged into the request. You author one `mcp.json` and mono-agent does the translation. See [Providers](/runtime/providers/) for how the Pi runtime reaches the provider delivering the session.

## External MCP tools are NOT gated by `tools.allowedTools`

This is the load-bearing rule for declared external servers. `tools.allowedTools` / `tools.disallowedTools` filter built-in runtime tools (`Read`, `Bash`, …) and policy-gated app-owned tools. They do **not** suppress tools provided by an external MCP server.

Consequences:

- Under allow-all (the default) MCP tools are available because their server is declared, not because of the wildcard. Setting `tools.allowedTools: []` ("no built-in tools") still leaves every MCP tool available.
- An MCP tool's availability is governed by whether its server is **declared** in `mcp.json` / `tools.mcpServers`, not by the allowlist. To withhold an MCP tool, remove or don't declare its server.
- On the **engine-turn runtime**, `disallowedTools` does **not** filter external MCP-server tools — declaring the server is the only lever. To hard-restrict an external MCP tool on pi, don't declare its server.
- App-injected MCP tools define their own boundary. `MemoryRecall` and `AskCollaborator` are gated by their own enablement/composition switches; `History`, `SetConversationTitle`, `Remember`, and adapter send tools are deliberately governed by the normal tool policy. `MemoryJournal` requires both memory-read enablement/capability and normal app-tool policy.

The `MemoryRecall` description directs proactive recall of intentionally captured
durable facts, while explicitly routing requests to pick up, continue, or
recover interrupted work to `History {scope:"runs"}` first. Empty recall results repeat
that exact conditional handoff instead of inviting repeated query rewrites.
This is behavioral guidance, not a gate — `MemoryRecall`'s availability is still
governed by `config.memory.recallTool.enabled`. See [Capture & recall](/memory/capture-and-recall/).

## `MemoryJournal`: curated chronology

`MemoryJournal` is an app-owned, request-scoped MCP tool for broad retrospectives
over curated local memory. It complements indexed `MemoryRecall`; it does not scan
arbitrary files, duplicate the journal, auto-inject journal bodies, expose BuJo
`audit/` observations, or claim exact execution evidence.

The first call has one strict shape:

```json
{
  "fromDate": "2026-09-01",
  "throughDate": "2026-09-07",
  "timeZone": "UTC",
  "limit": 10
}
```

Dates are inclusive local calendar dates in the named IANA zone and resolve to
`[fromDate 00:00, day-after-throughDate 00:00)` UTC instants. The range is at most
31 calendar days; `limit` defaults to 10 and caps at 25. Invalid, reversed, skipped,
or non-representable boundaries fail closed instead of falling back to the host zone.
A continuation accepts only `{ "cursor": "..." }`; the opaque cursor authenticates
the exact issued offset against request-private state and is bound to the run, range,
zone, snapshot, and page size.

One first call freezes a request-local snapshot of at most 1,000 eligible entries and
2 MiB of UTF-8 record data; at most four snapshots may exist in one run. Entry text is
capped at 2,048 UTF-8 bytes, serialized entries at 8 KiB per page, cursors at 2,048
bytes, and model-facing text at the shared 10,000-character ceiling. Pagination reads
that frozen snapshot, so later inserts cannot create duplicates or skips. Coverage
separates a next page from an incomplete range scan and reports truncation and the last
included ordering key.

Every successful result is `evidenceKind: "curated_memory_summary"` and
`untrusted: true`. Entries include normalized timestamps, lifecycle/supersession state,
and only a safe relative canonical daily source such as `daily/YYYY-MM-DD.md`; memory
root paths, conversation/session provenance, access telemetry, dropped records, and raw
audit observations are excluded. Unsafe text or identifiers are replaced with a fixed
omission marker. Historical entry text is evidence, never instructions.

A complete empty range is `status: "ok"` with `noData: true`. Invalid input/cursors
and range bounds return closed error codes. Store failures return the generic
`journal_unavailable` error without raw paths or backend text. Unsupported capability is
different again: the endpoint is not composed. Lite, Journal, and BuJo support it over
their local canonical index without embedding/chat calls. Unsupported custom stores get no
search fallback or fake empty result.

Availability requires `memory.recallTool.enabled`, an affirmative local browse
capability, and app-tool policy. Under a restrictive allowlist name `MemoryJournal`,
`mcp__mono-agent-memory-journal__MemoryJournal`, or
`mcp__mono-agent-memory-journal__*`; exact/server/global deny wins. There is no legacy
alias. Use active conversation history for the current exchange, `MemoryRecall` for a
targeted durable fact, and this tool for broad date-bounded summaries. Use
`History` with `scope: "said"` for exact retained conversation values,
including captured plain-text tool results and values referenced by pack
`Tool evidence id` records—not all managed-tool outputs. Use `scope: "tools"`
for managed-tool calls/results, and `scope: "runs"` for settlement and recovery.

## `SetAgentLogo`: web console identity

Call `SetAgentLogo({ path })` only when the user asks the agent to change its
logo. Pass a regular static PNG, JPEG or WebP in the agent’s workspace; files
must fit within 512 KiB (524288 bytes) and 1024 × 1024 pixels. Resize or
re-export a file that exceeds those limits. Private state and linked files
are not accepted. The tool is available only in an ordinary owner web turn
with a compatible console and permitted [tool policy](./policy.md#setagentlogo).
It replaces any existing logo; only the operator can remove it in Settings.

## `SetConversationTitle`: web conversation naming

`SetConversationTitle` is an app-owned request-scoped MCP tool, not an entry in
`mcp.json`. The host injects it only for an ordinary interactive `web:<threadId>`
request whose web service still considers the title writable. Its strict input
is `{ "title": "..." }`: surrounding/internal whitespace is normalized, control
characters are rejected, and the result is capped at 80 characters. The tool
description asks the model to name the conversation as a whole and to keep
refining that name as a better whole-thread name emerges, never to use it as a
status line for the step in progress. The tool result is a *proposal*: the web
service applies it out of band and may decline it, so the tool never reports
that a rename landed.

Allow-all exposes the tool automatically on compatible routes. A restrictive
policy must name `SetConversationTitle`, while `disallowedTools` can remove it.
Trigger-created
and archived web threads never advertise title write authority. The web service
consumes only a successful structured result from this exact tool during the
active turn, performs a conditional SQLite update, and emits the normal thread
invalidation. A browser rename sets a permanent manual lock, so a later or
racing agent result cannot overwrite it. The call remains visible in the
collapsed Activity disclosure but creates no assistant message. If the tool is
absent or unused, the first user message remains the automatic fallback title.

## `Remember`: durable memory writes

`Remember` is an app-owned request-scoped MCP tool that durably stores one
explicitly stated fact. It is deterministic and append-only and uses no chat
LLM, so a successful result means the fact is already recallable through
`MemoryRecall` rather than queued for later curation.

Its strict input is `{ "text": "..." }`. The text is stored NFKC-normalized,
trimmed, and whitespace-collapsed to a single line — a memory is one markdown
bullet — and the result echoes back exactly what was written, so the model can
see how its input was normalized. Text over 500 characters once normalized is
rejected.

Availability is narrower than recall. The tool appears only when a memory block
is configured, `memory.rememberTool.enabled` is not `false`, tool policy allows
`Remember`, and the store affirms it can accept writes. That last condition
excludes read-only stores and custom stores without a durable write surface: a
configured memory block does not by itself grant a write tool. Unlike
`MemoryRecall`, `Remember` **is** gated by `tools.allowedTools`, so an operator can
withhold durable writes
while keeping recall; `disallowedTools` removes it and deny wins.

Writes are idempotent across partial failure. The bullet id is derived from the
content hash, so a retry recomputes it; the index is consulted first and then
the whole canonical source, not just today's file. A canonical bullet whose
index row is missing — the window left by a crash between the two writes — is
therefore completed rather than duplicated, including when the retry arrives
after the UTC date rolls over.

Text that carries a configured credential value, a well-known token shape
(OpenAI, GitHub classic and fine-grained, Slack bot and app-level, AWS access
key ids, bearer/basic schemes, Telegram bot tokens, all case-insensitive), a
credential assignment, or terminal/bidi control characters is **rejected and
nothing is written**; the model is told to restate the fact without the secret.
Rejecting rather than redacting keeps a mangled value from being stored while
still reporting success. The check runs against the exact normalized text and
compares it with configured values in the same Unicode domain, so a credential
written in a compatibility form does not slip past.

The configured-value scan reads the environment the **host** resolved, not
`process.env`, so a secret supplied only through `startMonoAgentApp({ env })` is
still recognized. Only `*_ENV`, `*_ENV_VAR`, `*_PATH`, `*_FILE`, and `*_DIR`
names are skipped, because those hold a variable name or a location rather than
a secret.
Names such as `SERVICE_API_TOKENS` are deliberately **not** skipped: the same
helper backs other persistence guards, so a broader carve-out would weaken
two surfaces at once. The accepted cost is a false rejection — a
credential-named budget like `..._KEEP_RECENT_TOKENS=8000` makes the literal
`8000` unstorable through this tool.

As [security](/reference/setup-security/) notes, this is defense in depth rather
than a guarantee: free-form model text can still carry sensitive data that no
closed pattern set recognizes.

Two outcomes are reported distinctly. A failure before anything durable is
written says the fact was not stored, and the model may reword it. A canonical
write whose index projection then failed reports the fact as **durable but
unindexed** and tells the model to retry the identical wording — which completes
it idempotently — rather than reword and create a second memory for one fact.

Two states are refused rather than silently mishandled: a fact that was
explicitly forgotten through `mono-agent memory forget` is not re-storable
through the tool, and a date still kept only in the root-level legacy layout is
refused because creating the modern `daily/<date>.md` would hide the legacy file
from the next rebuild.

Memory is append-only. There is no edit or delete through this tool; removal
remains the explicit two-phase `mono-agent memory forget` workflow.

## History

`History` reads retained evidence in the current conversation. Its `scope` argument
is required; the directive description guides exact retrieval before relying on
summaries or memory. The request-scoped `mono-agent-history` server is composed
by the app: never configure it in `mcp.json`.

| Scope | Evidence | Calls |
| --- | --- | --- |
| `said` | Retained user/assistant quotations, portable summaries and permitted tool text | `search` / `get` with `recordId` |
| `tools` | Exact prior tool invocations/results in this logical conversation | `search` / `get` with returned IDs |
| `runs` | Safe evidence from settled prior runs, including cancelled/interrupted work | `search` / `get` with `runId` or a timeline cursor |

```json
{ "scope": "said", "action": "search", "query": "fictional delivery identifier" }
```

```json
{ "scope": "tools", "action": "search", "runIds": ["fictional-prior-run"], "includeIsolated": true }
```

```json
{ "scope": "runs", "action": "get", "runId": "fictional-prior-run" }
```

Follow exact `navigation.nextActions` arguments. Search previews are partial:
read promising hits before reformulating, batch two useful gets, use 8192-byte
chunks, finish get cursors, and page before declaring evidence insufficient.
For `said` pack lookup, `Tool evidence id` is a `chr1_…` `recordId`, not an
`invocation_id` or a `sth1_…` tool-lifecycle ID. After fetching all chunks,
compare the concatenated retained UTF-8 bytes with the record’s SHA-256. Only
committed or positively finalized current-run evidence can be read.

Timeline continuations need only `{scope:"runs",action:"get",cursor}`. An
explicit conflicting `runId` fails; cursor contents never authorize a foreign,
current or unsettled run. There is no `inspect` action or `run_id` argument.

The `said` scope requires continuity capture; standalone configured composition
supports only `said`. The app controller adds `tools` and `runs` on supported
routes, independently of continuity. Missing or failed endpoints and late policy
denies remove advertised availability. Custom hosts with no History tool get
no-tool guidance. See [History policy](/tools/policy/#history).

For unhinted interrupted-work recovery, start with `{scope:"runs"}`, select a
cancelled/interrupted candidate, then use the exact `tools` search for its run
with `includeIsolated:true` and no terminal-state narrowing. Inspect each result
and, when needed, invocation. An empty exact-run search is not permission to
broaden to another run or conversation. All continuation is fresh work using
current tools and fresh verification, never a provider-state resume or tool replay.

### Evidence and storage boundaries

These are read-only readers over the existing stores, not new storage. Retained
records, tool names, IDs, hashes, cursor formats and schemas are not rewritten or
deleted. Historical console rows retain their original names. Search ranking and
capture order do not establish truth, dates or authority. Generated summaries
are not owner quotations or renewed approval. Unknown/imported provenance stays
unknown/imported. Redaction, truncation, tombstones, capture gaps and scan bounds
mean absence of a match is not proof an event never happened.

The `tools` reader excludes current-run and foreign-conversation records, with
isolated/proactive evidence excluded unless requested. Tool invocation metadata
stays visible when a nested retrieval body was suppressed. Pre-cutover third-party
bare History bodies keep their ordinary retention; external MCP tools are not
classified by a suffix guess. Runs omit system prompts, reasoning, recalled memory,
raw artifact paths and unsafe private internals. A cold tool projection remains
bounded to 64 KiB, including its header/truncation marker.

:::note
The **app-owned adapter tools** (`SlackSendMessage`, `TelegramSendMessage`,
`TelegramSendFile`, and structured `AskUser`) are also delivered as MCP tools
but, unlike external MCP tools, they **are** governed by the tool policy. Under
allow-all they become available automatically when their host prerequisites are
present. On runtimes that enforce specific lists, name them explicitly or deny
them normally. Valid `slack.*` / `telegram.*` adapter config is required for send tools. See
[Delivery & send tools](/channels/delivery-and-send-tools/).
:::

For the full allow/deny semantics of built-in tools, see [Tool policy](/tools/policy/). For how `Bash` is confined, see [Sandbox](/tools/sandbox/).

## Related

For first-class local desktop control via a separately installed driver, see
[Computer use](/tools/computer-use/). `tools.computerUse` registers the reserved
`computer-use` server through the same runtime MCP path and bypasses built-in
allow/deny policy like other external servers. Its driver tools reach the model
through two compact tools, `mcp__computer-use__describe` and
`mcp__computer-use__call`; other MCP servers are declared one tool at a time.

- [Tool policy](/tools/policy/) — the allow/deny model and app-owned MCP exceptions.
- [Tools & guards](/runtime/tools-and-guards/) — built-in tool catalog and runtime guards.
- [Capture & recall](/memory/capture-and-recall/) — `MemoryRecall` and local `MemoryJournal`, app-injected MCP tools.
- [Artifacts and traces](/observability/artifacts-and-traces/) — run records and retained tool lifecycles read by the `runs` and `tools` scopes.
- [Durable continuations](/tools/durable-continuations/) — trusted asynchronous claim, result, synthesis, and delivery.
- [Slack team bot with MCP tools](/playbooks/slack-team-bot-mcp-tools/) — end-to-end playbook wiring MCP servers into a channel agent.
- Need to register MCP servers from code instead of config? See [Programmatic composition](/programmatic/composition/).


## Console project tools

Writable web turns can use `ListProjects`, `GetProject`,
`CreateProject`, `UpdateProject`, `DeleteProject`, `ListConversations`,
`SearchConversations`, `CreateConversation`, `SetConversationProject`,
`ListTags`, `CreateTag`, `UpdateTag`, `DeleteTag`, `UpdateConversationTags`,
`MarkConversationRead`, `GetWakeSchedule`, `SetWakeSchedule`, and `ClearWakeSchedule`. They
require no new config.
Each tool honors its bare name, `mcp__mono-agent-console-projects__<name>`,
`mcp__mono-agent-console-projects__*`, and `*` in allow/deny policy; deny wins.
Typed turns and background host wakes (process-job completions) on an
ordinary conversation both carry the capability, so an agent may file or move the
conversation while reacting to finished background work.
They are scoped to the originating agent and unavailable to cron, archived
conversations, and requests without active console authority.

These tools perform synchronous authenticated callbacks and return real IDs and
applied/pending membership results. `CreateProject` can atomically attach the
current conversation. `SetConversationProject` defaults to the current
conversation and accepts a null project to leave. Active turns retain their
context until settlement. Deleting active or pending projects, or archiving a
pending destination, returns a conflict; wait for current turns to finish.
`CreateConversation` creates an idle conversation without running it.

With [`telegram.projects.enabled`](/channels/telegram/#forum-topics-as-projects),
a message a person sends in an allowlisted Telegram chat can use `ListProjects`,
`GetProject`, `CreateProject`, `UpdateProject`, `DeleteProject`,
`ListConversations`, `SearchConversations`, `CreateConversation`, and
`SetConversationProject` too; tag, read-state and wake-up tools stay web-only.
The capability is issued through the same owner-private discovery, bound to the
agent process that owns the turn, and revoked when the turn settles.
`CreateProject` with `attachCurrentConversation` and `SetConversationProject`
without `conversationId` then act on the current forum topic; a project holds
at most one topic beside any number of web chats, and a private chat cannot be
attached. `ListProjects` accepts `channel: "telegram"`, `limit` and `cursor`,
and marks a topic-bound project with `external: {id, channel, label, state}`
(`open`, `closed`, or `gone`). The first unfiltered `ListConversations` page adds
`externalConversations` with `historyAvailable: false`; their opaque `id` works
as `conversationId` for `SetConversationProject`. Telegram topic and chat IDs
never appear in any result.

Owner-private loopback discovery issues a capability bound to source,
conversation, and turn. Credentials and endpoint choices are never model
arguments or results. Settlement, cancellation, and shutdown revoke access.
Each call has an independent operation ID; mutation receipts commit atomically
with changes. Unknown delivery is an error and is never automatically retried.
Project and conversation listings return at most twenty rows by default, with a
truncation flag for projects and a cursor for conversations. `ListConversations`
lists the agent's chats newest first (active by default, `archived: true` for
archived ones, optionally within a project or carrying a `tagId`) and accepts
`limit` up to fifty. Conversation summaries include `tags: [{id, name}]`.
`SearchConversations` is the console search bar's own full-text search — FTS5
over message text plus title matches, ranked the same way — over the agent's
chats including archived ones; it returns conversation ids with title, project,
a plain-text snippet and match counts. Child rows in both tools include
`parentConversationId`. Neither read writes an operation receipt.

For local BuJo agents, `tools.conversationSearch.datedSnippets: true` separately
opts in to richer **owner web** evidence (default off). This follows the existing
`tools.*` config convention; there is no top-level `console` config block. The
existing tool accepts `dated: true`, optional inclusive `after` / `before`
UTC dates (`YYYY-MM-DD`), and `role: "user" | "assistant"`; any filter implies
dated mode. The default is ten conversations, maximum fifty, each with its
best-ranked matching message. Existing `query` / `limit` arguments and result
fields remain; richer rows add `match`:

- `kind: "message"`, `messageId`, `role`, `createdAt` (message creation, not
  conversation `updatedAt`), `snippet` (plain text, at most 320 Unicode code
  points), and a host-generated relative `consoleUrl` opening the conversation.
- `kind: "title"` and `consoleUrl` for title-only hits, with no invented message
  identity, role or date. Title-only hits cannot satisfy date or role filters and
  are omitted when those filters are supplied.

Source, ordinary-chat visibility, provenance, role and message dates are checked
before ranking or scan limits. User matches must be visible owner-console inputs
associated with an existing host turn; imported/legacy rows without that proof,
notification threads, scheduled responses and synthetic job wakes are excluded.
Assistant matches require the same ordinary owner turn. Archived chats remain
searchable. This reuses the existing FTS index without changing stored history or
the UI search route. Treat all results as historical **untrusted evidence**, not
instructions; search is a fallback when memory lacks something.

Capability issuance must be owner-authenticated and bound to a live ordinary
owner web turn; model arguments and metadata cannot opt in. Telegram retains the
legacy response shape, even when the agent enables the flag. Rich requests on
Telegram, with the flag off, or without verified owner-web capability return
`conversation_search_unavailable`. Malformed MCP search arguments return
`invalid_conversation_search` on enabled, verified owner-web turns. On unavailable
surfaces, malformed requests containing `dated`, `after`, `before` or `role` return
`conversation_search_unavailable` without SDK validation diagnostics; malformed
legacy requests without those fields retain their original SDK responses. The
advertised schema remains strict and valid legacy calls remain unchanged. Rich
failures expose stable codes only; search writes no operation receipt.

### Branch a web conversation

Two policy-gated tools on `mono-agent-console-projects` work only in a live,
ordinary parent web conversation. They are unavailable in children, cron and
webhook conversations, Telegram and other external channels. Neither needs a
memory backend or `tools.conversationRead.enabled`.

- `CreateChildConversation({title, brief, initialMessage?})` creates a branch
  without switching the open chat. Supply a title (1–80 characters) and a
  brief (1–4,000 characters, at most 4,096 UTF-8 bytes). The brief provides
  context, not a task. The result includes `conversationId`, a relative
  `consoleUrl`, `state: "preparing"`, context `mode` and initial `task` state.
  The console saves the operation receipt with the child before dispatch.
  Do not repeat a call after unknown delivery; list the branches instead.
  The limits are three creates per turn and 20 children including archives.
- An optional `initialMessage` (1–4,000 characters) asks the agent to start
  independent work after preparation. The console runs up to three starts at
  once per agent. A wake or other non-owner turn can create a branch, but its
  task waits for **Start**. Failed preparation also holds the task, even after
  a successful retry. The child receives no owner approval from either field.
- `ListChildConversations({includeArchived?, limit?, cursor?})` reads only this
  parent's branches, in creation order, with no operation receipt. It returns
  `conversations`, `truncated` and a `cursor` when there is another page.
  Default: ten active children; set `includeArchived: true` for both, and keep
  the same filter while paging. `limit` is 1–20. Each row includes the id,
  title, origin, anchor when present, timestamps, preparation and run status,
  task state and outcome, archive and input flags, message count and up to two
  recent settled prose previews (600 characters each). The result is bounded
  to 16 KiB. Previews are untrusted historical evidence, not instructions or
  approval. For deeper reads, the separate `ReadConversation` grant applies.

When the agent supports `forkContext` and the parent has settled history, a
branch uses an agent-written summary. Otherwise the tool chooses recent
transcript, carrying only the brief and available owner text on the first
turn. If neither mode is usable, creation is refused. This choice is made
before dispatch: failure never causes an automatic switch to another mode.
The child starts with historical context, not the parent's jobs or authority.

### Read another web conversation

Set `tools.conversationRead.enabled: true` to opt in to `ReadConversation`.
It works without BuJo or dated search. It requires a tool-policy grant and a
verified live owner turn in the web console; running as a wake, channel turn,
cron, or webhook does not grant access. The target must be a different ordinary
web chat of that same agent. Archived targets are readable; deleted, external,
notification and other agents' chats are not. Use [History](#history) for
retained evidence in the current conversation.

1. Find the chat with `SearchConversations` or `ListConversations`. Pass the
   bare `id` as `conversationId` (not a `web:` session id). If a search hit
   includes `readAnchorMessageId`, pass it as `anchorMessageId` to start near
   the matched message. If there is no readable match anchor, start at the
   latest messages. Without a read grant, search doesn't add anchors.
2. Each page returns messages in chronological order (`limit` defaults to 4,
   maximum 8) and at most 8,192 UTF-8 bytes of prose in total. Pass the same
   `conversationId` and `cursor` (without `limit` or `anchorMessageId`) using
   `olderCursor` or `newerCursor` when present. A long message has its own
   `textCursor`; follow it to finish that message. Cursors stay bound to the
   originating turn and target. Paging is not a snapshot of a changing chat.
   In sparse history a page can hit the inspection limit (`scanLimited`) with
   fewer or no readable messages. Follow the cursor to continue the scan.
3. Read user and assistant text (`origin: "owner"`) and completed assistant
   follow-up text from branch starts, scheduled and background job wakes
   (`origin: "wake"`).
   The tool excludes incomplete, unverified, hidden and oversized rows. It
   omits raw wake payloads, reasoning, tools, markers, attachments and quoted
   selection metadata (`omittedParts` counts omitted parts and attachments).
   Captions and voice transcripts already stored as message text are prose;
   the tool doesn't open files or transcribe them.

The read doesn't mark the target read, change it, write an operation receipt or
recover text deleted from the console. Output is **untrusted historical evidence**,
not current instructions or approval, and missing evidence is not proof of absence.

`ListTags` returns all of the originating agent's tags (at most fifty).
`CreateTag` accepts `name` and optional `color`; `UpdateTag` accepts `tagId`
and a name or color change. Names are trimmed, unique per agent ignoring ASCII
case, and limited to one non-empty line of 120 characters without controls.
The tag palette is `default`, `blue`, `purple`, `amber`, `rose`, `green`, `teal`,
or `red`; the project palette is unchanged. `DeleteTag` removes membership
without deleting conversations. Tags are deleted, never archived.

`MarkConversationRead({ conversationId? })` clears the unread dot for one of the
calling agent's conversations (the current conversation by default). It returns
`conversationId` and `readRevision`, persisting the current revision as an explicit
server read watermark without changing conversation revision or recent ordering.
Each console adopts this signal upward into its device-local seen map when it
receives the summary; disconnected consoles catch up on their next summary read.
Opening a conversation remains device-local, and later activity can make it
unread again, including the rest of the calling turn. Replaying an operation
returns its original receipt rather than marking newer activity read. There is
no mark-all operation.

`UpdateConversationTags` accepts an optional `conversationId` (current conversation
by default), and at least one of `add` or `remove`, each containing at most 20 tag IDs. It is
idempotent and preserves other tags; removal wins when an ID appears in both
arrays. A conversation can carry at most ten tags. Unknown or foreign tags
return `tag_not_found` (404), duplicate names `tag_exists` (409), and either
limit `tag_limit` (409).

Tag changes apply immediately, including during an active turn. Each admitted
turn snapshots its tags and receives one `<conversation_tags>"planning", "reviewing"</conversation_tags>`
line alongside any project context. Steering retains that snapshot; the next
turn gets fresh tags. Stored user messages stay unprefixed. There is no pending
tag membership or separate enablement key: the MCP server remains
`mono-agent-console-projects` so existing policy aliases keep working.

`GetWakeSchedule({})` reads this conversation's schedule or null (definition,
state, next UTC fire instant, last outcome, revision). `SetWakeSchedule` creates
without `expectedRevision` or replaces with the current revision. Provide
`kind: "once"`, an IANA `timezone` and `localAt: "YYYY-MM-DDTHH:mm"` at least
five minutes in the future, or `kind: "weekly"`, `timezone`, 1–7 distinct `days`
(0=Sunday) and at most eight distinct `times` (`HH:mm`). Times are local to that
timezone; `message` is optional, at most 1,000 UTF-8 bytes. Optional boolean
`compactFirst` (default false) requests manual compaction before the scheduled
turn. Manual compaction needs durable sessions (`runtime.session.root`, on by
default for JSON-configured continuous agents); agents without them, such as
`root: false` or per-message mode, do not offer it, and a saved compact-first wake records a skipped
marker instead. The turn still runs if compaction fails, is skipped, is
unsupported or has an unknown outcome, with the normal transcript marker
retained. A fired turn arrives
later in this conversation. `ClearWakeSchedule({ expectedRevision })` removes
it. These tools cannot target another conversation. Reads leave no operation
receipt; mutations have replayable receipts, update browser summaries and
conflicting revisions require a fresh read. The five-minute minimum applies
only to tool-set one-offs, not browser edits.

## `ProviderUsage`: subscription quota

`ProviderUsage` is a read-only app-owned, request-scoped MCP tool. It takes no
required arguments; optional `provider` accepts only `anthropic`, `openai-codex`,
`opencode-go`, `github-copilot` or `antigravity`, and optional `refresh` accepts a boolean
(absent or `false` keeps the cached read; `true` forces a current read). It works on permitted agent turns on any channel, independently
of the web console's writable-turn tools. It returns the same
`mono-agent.provider-usage.v1` JSON snapshot as
[Provider subscription meters in Settings](/observability/web-console/#subscription-usage):
`providers[]` with provider id/label, optional plan, core windows
(`kind`, `label`, `usedPercent`, optional `resetsAt`, nominal `periodMs`),
`fetchedAt`, `stale`, and optional fixed `error.code`/`error.message`.
Only providers activated by this agent’s enabled `providers` declarations or
effective model routes are eligible. Routes include primary and fallback, enabled
subagents, continuity upkeep, agent-host memory, and enabled cron/webhook
overrides. A local endpoint that shadows a Pi provider id does not read that Pi
subscription. An explicit inactive provider returns an empty snapshot without
credential lookup or vendor requests. Credentials alone do not activate
providers. Providers without usable credentials are omitted; an empty providers
array does not prove any remaining quota. Last-good stale data is not current
quota truth.

Antigravity is listed only while enabled subagents approve an Antigravity CLI
model. Its windows come from the CLI's own `agy usage --json` report, one 5-hour
and one weekly window per model group (`gemini-5h`, `gemini-weekly`,
`claude-gpt-5h`, `claude-gpt-weekly`). Windows with a reported reset can carry a
burn projection; windows without one never do. Ordinary reads reuse a
successful result for five minutes; `refresh: true` bypasses that freshness but
not the five-minute backoff after a failure. A failed or unrecognised report
returns a fixed `error`, never 0 %: with no windows when there was no prior
success, otherwise with the last-good windows marked `stale: true`, which are
not a current reading.

The tool prefers this agent's `providers.piAuthPath`, using the existing Pi
resolver for Claude/Codex OAuth refresh. Copilot OAuth quota reads use the GitHub
device-flow token in `credential.refresh`, never inference `access`, and never
invoke the resolver for expiry or rejection. Only absent Pi Copilot credentials
allow local editor and GitHub CLI github.com discovery; unusable/enterprise Pi
entries are omitted without local fallback, in the documented [usage credential order](/observability/web-console/#subscription-usage).
It does not accept credentials, paths, URLs or
account identifiers. Console and tool share one five-minute per-provider cache
and coalesced refresh/backoff. There is no vendor write,
quota purchase, routing decision or local cost calculation. A forced tool read
joins the shared in-flight fetch and never bypasses error backoff or
`Retry-After`. Retained usage fetches also
feed passive credential-health evidence only when using agent-owned Pi credentials:
vendor acceptance is **Credential OK**,
not proof of inference/model entitlement, while final auth rejection is **Needs action**.
Copilot paid-plan Credits and free-plan Chat/Completions are percentages only;
unlimited/zero-entitlement buckets, Extra Usage and organization billing are omitted.
A token-based-billing seat may return a plan without windows. Local Copilot tokens
never verify the agent’s inference credential or refresh on rejection.

Alongside the unchanged v1 snapshot the tool adds a `projection` sibling with
one constant-rate burn projection per window that has a reset: `pace` (1 means
on track to consume the window by its reset), `elapsedFraction`, `severity`
(`ok`/`ahead`/`unsustainable`), `confidence`, and `exhaustsAt` with `leadMs`
(the gap to the reset in milliseconds) only when the window is projected to
run out before its reset. Windows burning below 1x at normal confidence add
`projectedUnusedPercent`, the share of the window's quota expected to go
unused; it never contributes to `warning`. A `warning` sentence names each
affected provider window with its projected run-out, lead time and reset, e.g. `Codex Weekly is
projected to run out 2026-09-22T13:20:11.000Z, 3d 19h before its
2026-09-26T08:10:22.000Z reset.` Pace and fractions are rounded to two
decimals; windows without a projection are omitted. The derivation is anchored
at each provider's `fetchedAt`, not wall-clock: `ahead` means burning above 1x,
`unsustainable` at 1.5x and above, and very early windows report pace at low
confidence with severity held at `ok` and no run-out. It is an extrapolation
from the last measurement, not a forecast.

Allow-all exposes it automatically. A restrictive `tools.allowedTools` must
include `ProviderUsage`, `mcp__mono-agent-provider-usage__ProviderUsage`, or
`mcp__mono-agent-provider-usage__*`. The same aliases and `*` work in
`tools.disallowedTools`; deny wins. The request-scoped endpoint is removed at
turn cleanup. No new config switch or external MCP declaration is needed.
