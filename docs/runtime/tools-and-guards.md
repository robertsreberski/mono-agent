---
title: "Built-in tools & auto-guards"
description: "Understand mono-agent's built-in tools and automatic protections for processes, web access, tool output, telemetry, retries, and safe parallelism."
sidebar:
  order: 6
---

This page covers mono-agent's managed built-ins (Read, Write, Edit, Glob, Grep, Bash, Exec, NodeRepl, WebFetch, WebSearch, Agent) and the runtime guards that protect each turn: loss-aware process execution, the tool-output bloat guard, per-run usage/cost tracking, bridge-driven Pi context compaction, and WebFetch's in-tool retry. It also notes which behaviors you configure versus which run automatically.

## Configured local peers (`PeerAgent`)

`PeerAgent` calls another running local mono-agent by a named ACP thread. It is
not an `Agent` profile: the peer keeps its own tools, model, workspace and
credentials. Configure `peers.finance.sourceId` and allow `PeerAgent` in
`tools.allowedTools`; only running compatible peers appear in its description.
`send` waits for a bounded untrusted answer, or `background:true` returns a
started process-job receipt when an exact-origin wake is available. `stop`
requests ACP cancellation. ACP-served turns can only send in the foreground.
Named sessions survive restarts without replaying interrupted prompts; a lost
session starts fresh only on the next explicit send. Signed generations reject
replays and the source chain rejects cycles before a nested foreground call can
deadlock its origin. A peer's `AskUser` now returns an untrusted bounded ACP
form to this caller: `answer` with its current `questionId` and form field IDs,
or `decline`; answer from your own evidence or ask your own user. The bridge
rejects invalid/sensitive forms, and a peer request is not owner approval. See
[ACP bridge](/programmatic/acp-bridge/) for the handoff and trust boundary.

## Subagents (`Agent`)

`Agent` lets the main agent hand a self-contained task to a helper that works
independently and reports back. It exists only on the pi runtime, and only when
`subagents.enabled` is true **and** `Agent` appears in `tools.allowedTools` —
`mono-agent validate` warns when one half is configured without the other. The
console offers the same two halves as one **Turn on delegation…** action in
**Settings → Subagents** (older agents: **Enable subagents…** in Capabilities): it sets `subagents.enabled` and,
only for a restrictive explicit allowlist, appends `Agent`, while omitted or
allow-all policy, deny rules and profiles stay untouched. It refuses when the
policy denies `Agent` or when no `subagents` block is configured.

```json
{
  "tools": { "allowedTools": ["Read", "Glob", "Grep", "Agent", "AgentManage"] },
  "subagents": {
    "enabled": true,
    "maxConcurrent": 5,
    "models": [{ "name": "fable", "model": "anthropic:claude-fable-5-1" }, "openai-codex:gpt-6-astra"],
    "definitions": [
      {
        "name": "researcher",
        "description": "Reads code and docs to answer a factual question. Read-only.",
        "prompt": "You are a codebase researcher. Answer with file:line citations. Never modify files.",
        "allowedTools": ["Read", "Glob", "Grep", "WebFetch"],
        "maxTurns": 25
      }
    ]
  }
}
```

Each definition needs exactly one of `prompt` or `promptPath`. The `Agent` tool
takes `{prompt, name?, description?, model?, effort?}`; with no `name` it runs a
read-only general-purpose researcher. `model` is offered only when the operator
configures a non-empty `subagents.models` allow-list. Entries can be full model
reference strings or `{name?, model}` objects. An omitted name uses the canonical
reference; explicit aliases must be lowercase kebab-case, 1–40 characters, unique,
and distinct from profile names and `general-purpose`. Duplicate model references
are rejected. Unknown call-time choices fail with the allowed names.

Model and effort each resolve independently: **call-time override → profile pin →
parent effective value → base/runtime default**. Inheritance follows the parent's
current turn, including per-conversation model choices and effort overrides.
Both options work with configured profiles, authored helpers, and general-purpose,
even when authoring is disabled. The parent's fallback chain does not implicitly
add choices to `subagents.models`.

**Shared profile settings and model choice names.** The array above stays
valid and is never rewritten. To give every saved profile the same model,
effort, tools, blocked tools or MCP servers, opt into the object form instead:

```json
{
  "subagents": {
    "enabled": true,
    "models": [{ "name": "fable", "model": "anthropic:claude-fable-5-1" }],
    "definitions": {
      "defaults": { "model": "fable", "allowedTools": ["Read", "Glob", "Grep", "WebFetch"], "disallowedTools": ["Bash"] },
      "profiles": [
        { "name": "researcher", "description": "Answers factual questions with citations.", "promptPath": "prompts/researcher.md" },
        { "name": "editor", "description": "Tightens wording.", "prompt": "Edit for clarity. Keep the author's voice.", "allowedTools": ["Read"] }
      ]
    }
  }
}
```

`defaults` applies to saved profiles only; helpers the agent describes itself
and the general-purpose helper never use it. A profile's own `model`, `effort`,
`allowedTools` and `mcpServers` replace the shared value, and its
`disallowedTools` add to the shared ones. An explicit empty `allowedTools: []`
keeps the read-only set (`Read`, `Glob`, `Grep`, `WebFetch`, `WebSearch`)
instead of the shared list. `defaults.allowedTools` can't list `*`, `Agent` or
`AgentManage`. A profile or `defaults` model written without a provider prefix,
such as `"fable"`, names a `subagents.models` choice; full references and
`{ "model": …, "context1M": … }` pins work as before. Naming a model directly
in a profile does not add it to `subagents.models`, but every listed choice is
also one the agent may pick for any helper at call time, or for a persistent subagent
through `AgentManage`. Agent versions before this layout refuse the object form
and choice names with a validation error rather than ignoring them.

**How many run at once.** Helpers started from one reply share
`subagents.maxConcurrent` (default 5, at most 10) and `subagents.maxPerTurn`
starts (default 20), in the background or not. Background helpers in one
conversation are also bounded by `processJobs.maxActivePerConversation`
(default 4, at most 8), persistent subagents per conversation
(`subagents.instances.maxPerConversation`, default 8; idle ones count until
closed, and a full set refuses a new one instead of queueing it), and
free agent-wide slots under `processJobs.maxConcurrent` (default 8, at most 32),
which background commands and every other conversation share. Extra background
work waits in a queue of 8 for up to 5 minutes, then fails. Each run ends at its
time limit (`subagents.timeoutMs` or a profile's `timeoutMs`, default and at most
4 hours), after `maxTurns` model turns (default 100), or shortly before an
explicit `processJobs.maxRuntimeMs`, whichever comes first. For room for
eight background subagents of up to four hours each on a fresh agent, set
`subagents.enabled: true`, `subagents.maxConcurrent: 8`,
`processJobs.enabled: true` and `processJobs.maxActivePerConversation: 8`.
These are a target for one conversation, not a guarantee: agent-wide slots
are shared, and a lower `subagents.maxPerTurn` or `processJobs.maxRuntimeMs`
still limits. Background subagents are persistent: they also need
`subagents.instances.enabled` left on and both `Agent` and `AgentManage`
allowed for the agent. Without `Agent` no subagent starts; without
`AgentManage` only one-off subagents run, while the reply waits.

Background work protects its job storage with the native sandbox. When no
working sandbox is available, background commands and turns are refused. The
one exception is the JSON-only trusted-host setting
`processJobs.unsafeAllowUnprotectedState`, which you must set yourself in the
agent folder; nothing turns it on for you. See
[Unsafe trusted-host posture](../tools/background-process-jobs.md#unsafe-trusted-host-posture).

In the web console, **Settings → Subagents** edits all of this, including a
background setup that drafts only the changes a chosen count and run time
need; see [Web console](../observability/web-console.md).

For example, `Agent({name: "researcher", prompt: "Find the relevant callers",
model: "fable", effort: "high"})` keeps the researcher's prompt and tool policy
while changing its route. Pinned or overridden values appear in the result header
and structured `requested` details; `executed` details reflect the successful route
when the child reports it, including fallback differences.

**Subagents built at call time.** A pre-declared profile means editing config and
restarting for every new specialization, so the agent can also author one on the
spot: passing `systemPrompt` (plus a kebab-case `name`, and optionally `tools`,
`model`, and `effort`) builds a one-off subagent for that call instead of selecting a
profile. Only `tools` requires `systemPrompt`; configured profiles retain their
operator-defined tool policy. A name that collides with a configured profile is
rejected so the activity log stays unambiguous.

What an authored subagent may reach is an operator decision, not the model's.
Requested tools are intersected with a ceiling, and anything dropped is reported
back in the result so the model stops asking for it:

```json
{
  "subagents": {
    "enabled": true,
    "inline": { "allowedTools": ["Read", "Glob", "Grep", "Edit", "Bash"] }
  }
}
```

The same ceiling clamps the built-in general-purpose profile to the intersection
of its read-only defaults; configured profiles retain their explicit contracts,
and a ceiling with no read-only tools rejects general-purpose instead of widening
it. Omitting `inline.allowedTools` caps authored subagents and general-purpose at
the parent agent's own built-ins (its `tools.allowedTools` minus
`tools.disallowedTools`), so a helper never reaches further than the agent that
built it. Omitting `tools` on the call gives a read-only helper. Set
`inline.enabled` to `false` to allow only pre-declared profiles; the `Agent`
tool then takes exactly `{prompt, name?, description?}` with `name` restricted
to the configured profiles.

**What comes back.** The main agent receives the subagent's final answer plus a
compact log — one line per tool call with a short argument summary, ok/error,
and duration — capped at roughly 24 KB. It does not receive raw tool output. A
subagent that fails, times out, or returns nothing still reports its activity
log, since that log is usually the most useful part of a failed delegation.
When the answer exceeds 12,000 characters, the log is elided, or the result hits
its byte cap, the complete result is written to the run's tool-output artifact
directory through the same sink other oversized tool payloads use, and the
retained text names that file directly under its header
(`[result truncated; full result saved to: …]`) so the main agent can `Read` it.
Without a configured artifact sink the text says the full result was not saved.

**What operators see.** Foreground subagent tool calls stream live to the web console
console as its own entry, named `<profile>▸<tool>` and bracketed by the
subagent's own start/finish rows. The subagent's thinking and prose stay
internal — only its final answer reaches the parent, through the tool result.
Detached persistent children instead publish bounded, redacted tool progress and
a terminal report in the web Background jobs card, with an agent icon and a
scrollable body; the parent Activity keeps the launch and terminal job rows.

**Limits.** `maxConcurrent` (default 5) is an upper bound on simultaneous
subagents; the provider may schedule fewer. `Agent` calls can overlap even when
stateful tools are offered, but an **invoked** stateful, MCP, or unknown tool is
an exclusive barrier: earlier calls settle first and later calls wait.
Overlapping children share the workspace, so give parallel children disjoint file
ownership rather than allowing competing writes to the same paths. `maxPerTurn` (default 20) bounds the total per parent turn and is the real
runaway guard, since a delegation loop can spend budget serially without ever
hitting the concurrency cap. Each subagent gets `maxTurns` (default 100) and
`timeoutMs` (default four hours), and its timeout starts only once it actually
begins, not while queued.

All children get a foreground Bash/Exec `timeout_ms` ceiling bounded by
`subagents.commandTimeoutMs` (positive integer milliseconds, default 30 minutes).
Detached persistent children (`Agent` / `AgentManage` with `background: true`)
clamp it to their process job’s remaining runtime at child-run setup. Foreground
children clamp it to their remaining turn time minus a settlement reserve (10%
for short turns, at most 15 seconds). Tool descriptions and the child envelope
show the effective ceiling; the child timer and parent abort can stop commands
sooner, as can the detached job deadline. Interactive parent turns and NodeRepl
keep their 120-second caps. Child-owned background commands remain unsupported.

**Budget visibility.** Every child sees its effective budget in its turn
envelope, measured when its run starts (after queueing and setup): `asOf`, the
turn deadline and remaining milliseconds, and whether the configured turn
timeout or the owning job's remaining runtime set it (`turnLimitedBy`). It also
sees `maxTurns`, and for a detached child the job's hard deadline. A persistent
child also sees its instance turn number against `subagents.instances.maxTurns`.
The command ceiling stays in its own `command` field. The max-turns wrap-up
shows `phase: "wrap_up"` with three turns and the time left on the original
clock. On the Pi-native runtime, long runs also get sparse refreshes. A short,
timestamped fact is attached to the first tool result placed after half, a
quarter or a tenth of the run's clock or turns remain, or before the last turn.
The fact exists only in the provider request. Recorded tool output, runtime
events, the console, the session journal and the parent keep the tool's own
result. Within the run, every later request repeats the same bytes. The note is
dropped after compaction and is never carried into the child's next turn. Notes
add no request or steering, and leave the cached system and tool prefix alone.
They are informational; timers, job deadlines and `maxTurns` enforce the limits
as before. Children started by the runtime's default runner (library use without
an app host) get the same facts as one short snapshot ahead of their prompt.

**Provider outages.** `subagents.providerRetryBudgetMs` (integer 0–180000 ms,
default 120000) gives each child assistant request a shared pre-/post-generation
outage window on Anthropic, OpenAI Responses and Codex. Zero restores legacy;
inherited `providers.piNative.piMaxRetries: 0` disables retries entirely. Parent
turns use the independent `providers.piNative.requestRetryBudgetMs` window
(also default 120000); other adapters and Bedrock's AWS policy stay unchanged. Throttling keeps
short header-aware handling, cancellation interrupts sleeps, and no tool is
replayed. The window is not a hard request timeout; unknown-outcome resends can
duplicate billing. Exhaustion retains bounded request-attributed phase/count/
time/cause diagnostics. See [provider retry timing and ownership](/runtime/fallback/#provider-outage-window).

**Guardrails.** A subagent is read-only unless its profile enumerates more (or,
for one built at call time, unless its `tools` request survives the ceiling), and
it never receives `Agent`, `AgentManage`, `AskUser`, or any channel-send tool — it cannot
message the user or spawn subagents of its own. It inherits the parent's sandbox
and cannot widen it, gets no MCP servers unless its profile names them, and runs
with no provider session of its own. Without a call-time override or profile pin,
it inherits the parent's effective model and effort. A child using the base model
uses the shared fallback/retry runtime; a different resolved model goes through
the host's `runtimeForModel` callback so the shared router cannot replace it with
the base model.

**Skills.** A subagent inherits the parent's skill index and the `ReadSkill` tool
whenever the agent runs with `context.skillDisclosure: "index"` and a
`context.skillsRoot` — the index is appended to the profile prompt, and the child
pulls any body it needs on demand. It never receives inlined skill bodies:
`selectedSkills` and `skillMaxBytes` are full-disclosure concepts and do not carry
over. Under full disclosure a child gets no index, matching its parent. Opt a
profile out with `"disallowedTools": ["ReadSkill"]`, which withholds both the tool
and the index. A profile pinned to a model whose runtime lacks skill support
is skipped automatically rather than failing the run, since a
non-empty skill list makes skill support a routing requirement.

### Persistent subagents

With subagents enabled, persistence is available when effective tool policy
allows both `Agent` and `AgentManage` (explicitly or through `"*"`, with denies
applied). When only `Agent` is allowed, it keeps its stateless schema and the
Session envelope omits instance guidance. `Agent({name: "researcher", prompt: "Review the design", persist: true,
id: "reviewer"})` creates an instance and runs its first turn.
`AgentManage({id: "reviewer", message: "Now check this revision"})` resumes its own
engine-turn durable session. The parent transcript is never seeded into the child.
The selected model, effort, prompt, and profile are retained for that instance.
The tool copy states that a child is stateless by default and that `persist`
is for a child the parent will actually continue: a persistent instance holds
its transcript and one live instance slot until it is closed, and `background`
(which requires `persist`) is reserved for sustained work that outlives a reply.
Current global tool denies still apply on every turn. Only MCP server names are
retained; their configuration is resolved from the current catalog. A removed
server or unavailable retained route causes an error rather than using stale
configuration or silently changing the selected model.

`AgentManage({id, message, model, effort})` runs that continuation on a
different route. On the same source the child keeps its durable session and
full prior context (see [Switching sources](#switching-sources) for the exception); the
new route is persisted on the instance, so later continuations inherit it
without repeating it. `model` takes the same configured choices as `Agent` and
is offered only when the host configured any; `effort` takes the usual levels.
Both compose with `background: true`, `close: true` and `ack`, and both are
rejected — starting no turn and writing nothing — with `stop`, `steer`,
`inspect` and close-only calls, and for an unknown model name or effort level.
A turn that fails keeps the new route, because the next continuation should
inherit what was asked for. Any ordinary failed child turn can continue the same
instance only after native recovery certifies retained continuity, actual
ownership settles, and the parent inspects and acknowledges the evidence.
Detached recovery also requires `background: true`. Re-check partial effects;
there is no automatic replay. Lost/unknown continuity stays close/create only.
The ordinary-message recovery shortcut remains exclusive to certified timeouts.

Child runs forward `providers.piNative.piMaxRetries`, `maxRetryDelayMs` and
`transport` (as `piTransport`), including explicit zero, without inheriting parent
controllers or session authority. Per-call model choices remain independent.

IDs are conversation-scoped lowercase kebab-case, 1–40 characters. If omitted,
an id such as `researcher-1` is generated. Results include the id, turn count,
and status; the parent's Session envelope lists live instances on every turn.
Use `AgentManage({id: "reviewer", close: true})` when done, or combine a final
`message` with `close: true`. While a detached turn runs,
`AgentManage({id, steer: "<text>"})` offers text into that in-progress turn and
returns an honest receipt (`applied` / `pending` / `not_applied` / `unsupported`);
it starts no turn, and a foreground child can be reached by neither steer nor
stop, because it blocks the parent's own turn. See
[Background process jobs](../tools/background-process-jobs.md) for the receipt
table and the in-process, restart-truthful mailbox. A combined call closes only after a successful
message; busy, cancelled, timed-out, or failed turns keep the instance live.
Close-only calls do not spend the parent call budget.

Persistent native children automatically receive `AskParent({question, options?})`,
unless global or current profile tool policy denies `AskParent`. It is absent
from parent and stateless runs. The question must be non-empty and at most 2,000
characters; optional choices contain 2–5 non-empty strings of at most 200
characters, deduplicated after trimming (at least two distinct choices remain).
The tool durably saves the question before ending the child turn. It never
blocks waiting for a reply, calls the parent directly, or contacts the user.
`AskUser` and channel send tools remain unavailable to children.

The enclosing `Agent` or `AgentManage` result is successful with
`details.subagent.status: "awaiting_reply"` and structured `question` details.
Reply with ordinary `AgentManage({id, message})` into the same child transcript.
The Session envelope also includes a bounded, quoted pending question for
restart or compaction recovery. Failed replies retain the question; a successful
answer clears it; another `AskParent` replaces it. Close-only retires it.
A message combined with `close: true` stays open if the child asks again.

Configure `subagents.instances`:

| Field | Default | Limits / behavior |
| --- | --- | --- |
| `enabled` | `true` when subagents are enabled | `false` keeps stateless `Agent`, without persistence parameters, and removes `AgentManage`. |
| `root` | `<artifacts.dir>/../subagents` | Relative paths resolve like other config paths. |
| `maxPerConversation` | `8` | 1–32 live instances. |
| `idleTtlMs` | `86400000` (one day) | 60000–604800000; expiry is applied on registry access. Running instances do not expire. |
| `maxTurns` | `60` | 1–500 total child turns per instance; close and create another when exhausted. This differs from the per-run `subagents.maxTurns` model-turn cap. |

The registry and session JSONL transcripts survive restarts. An interrupted instance
returns to `awaiting_reply` when it has a pending question, otherwise idle; it does not rerun automatically. Closed and expired
records remain for up to 24 hours, bounded to 64 terminal records per
conversation and a 16 MiB registry. Terminal records are pruned before a write
would exceed that byte ceiling; an oversized live registry is rejected. Their
provider sessions are retired best-effort. `restart --clear-sessions` removes
the configured instance root and reports its registry and session-file counts.
One instance can run only one turn at a time; concurrent continuation or close
requests fail with a busy error. Continuations share `Agent`'s parent-turn call,
concurrency, output, and timeout limits. If a runner ignores cancellation, its
instance stays busy until that runner actually settles. If a retry or fallback
answers outside the retained durable session, the tool reports
`session_continuity_lost` rather than claiming the turn was retained. Close that
instance and create another with the context it needs.

There is no cross-conversation reuse. Persistent children can run detached
with `background: true` through the host-owned ProcessJobs lane; see
[detached persistent children](../tools/background-process-jobs.md#detached-persistent-children). Persistence grants no additional authority. Bare runtime
hosts without a conversation registry retain stateless `Agent` and reject
`persist`/`id` if passed directly.

### One role with explicit model choices

A saved role can approve an exact alias list or follow saved choices with
`"modelChoices": "@all"`. Each alias selects the native runtime or the official
Antigravity CLI. No call can pick a different source for an alias. A fixed list
never expands. `"@all"` follows all current and future named Approved models
(`subagents.models`) on the next configuration load, including Antigravity
models. Provider discovery and unnamed legacy references don't count. Plain
native profiles and inline helpers do **not** gain an external route. An existing explicit-role instance never acquires an alias
or route it did not start with. Older loaders refuse `"@all"`; before downgrading,
use reviewed Undo or replace it with an explicit reviewed alias list.

```json
{
  "subagents": {
    "enabled": true,
    "instances": { "enabled": true },
    "antigravity": { "roots": ["/absolute/worktrees"] },
    "models": [
      { "name": "local-review", "model": "openai-codex:gpt-5.5" },
      { "name": "external-review", "model": "@antigravity-cli",
        "antigravityModel": "gemini-4-hydrogen",
        "antigravityEfforts": { "low": "gemini-4-hydrogen-low", "high": "gemini-4-hydrogen-high" } }
    ],
    "definitions": [{
      "name": "reviewer",
      "description": "Check a proposed change.",
      "prompt": "Check the change against its requirements. Report evidence and omissions.",
      "model": "@choices",
      "modelChoices": ["local-review", "external-review"],
      "defaultModel": "local-review",
      "effort": "high",
      "allowedTools": ["Read", "Glob", "Grep"],
      "maxTurns": 12,
      "shareWithAntigravity": true,
      "antigravityMode": "read-only"
    }]
  }
}
```

Use the app host and up to 32 eligible **named** saved choices. `defaultModel`
is required with `"@all"` or more than one listed choice. For `"@all"` only, set
`"defaultModel": "@agent-default"` for new starts that omit `model` to use the
loaded agent’s `runtime.model`, even with no approved alias. Do not pass
`"@agent-default"` to `Agent` or `AgentManage`: it is not an alias and does not
use an approval slot. There is no fallback to list order, the parent turn’s
model, or another provider. Set `effort` on the profile, not the choice.
The shared defaults do not select a route here. Do not mix in legacy CLI
pins, subsets or defaults. Omission on a follow-up keeps the last committed
alias and effort. A new alias uses its own supported effort, preferring the
profile effort; a requested effort that cannot be honored fails. Native turns
require that exact prepared primary route. A refusal or failure never picks
another source. Only aliases and mappings still approved under the original
and the current policy qualify. If the bound agent default changes, omission
on an instance using that route does not retarget it: close it and start another.
A stale default route cannot export a cross-source handoff. Older runtimes reject
this opt-in, including a retained registry containing its instance rows after
config rollback. Use a compatible runtime to manage those rows; reverting the
setting alone does not downgrade the registry.

**Review both permissions and data sharing.** Only native turns use the role's
native tools, servers and `maxTurns`. With `"@all"`, selecting the policy and
confirming Review authorizes all approved aliases, including Antigravity
models you approve later. The Review for a new approval discloses if the model
can then run in Antigravity. Omit `shareWithAntigravity` in all-mode; an exact
list that includes a CLI choice still requires `shareWithAntigravity: true`.
On an Antigravity turn, Google's agent can receive the shared instructions,
task, explicit handoff and working folder contents under its own permissions.
This is operator consent for the role, **not** a new human confirmation per
transfer. Clear any explicit `antigravityMode` when removing the last eligible
CLI choice. Read the [CLI setup and mode
requirements](#antigravity-cli-profiles), including the exact saved denies
required for the example. Native providers are not necessarily local.
Changing models on the **same** source can expose the full conversation and
tool context to another approved model, including another native provider.

For a mixed role, both the parent's native access and the [Antigravity CLI
folder rules](#antigravity-cli-profiles) apply even on a native first turn.
Omit `workdir` on `Agent` to use the parent's working folder, or select an
eligible folder explicitly. Keep the same folder and worktree on every turn.
A shared `promptPath` must also be in an eligible folder; instructions are
limited to 64 KiB. Changing permissions, instructions or the
folder can require closing and starting another instance.

### Switching sources

```js
Agent({ name: "reviewer", id: "review", persist: true,
  workdir: "/absolute/worktrees/example", prompt: "Check the new parser." })
AgentManage({ id: "review", inspect: true })
// Use the latest eligible switchStamp from the receipt or inspection.
AgentManage({ id: "review", model: "external-review", effort: "low",
  message: "Check the boundary cases.", handoff: {
    from: switchStamp, decisions: ["Empty input must be rejected."],
    completed: ["Reviewed normal input."], remaining: ["Check the empty case."]
  } })
```

Only an explicit different-source alias **between clean, settled turns**
starts a fresh destination session. Switching back also starts fresh. This
keeps the logical id, shared folder, instance turn cap and cumulative spend,
not an earlier transcript. No automatic transfer of answers, tool logs,
reasoning, recovery evidence or native system context occurs. Files left in
the shared folder remain visible. Inspect again if the stamp is stale. No
switch during a pending question, busy turn, uncertain interruption,
unpublished result or recovery. Don't send a handoff for a same-source call.

Supply a plain, nonblank task (`message`, at most 4,096 UTF-8 bytes) and
all three lists. Each holds up to eight single-line items of at most 512
UTF-8 bytes each. `remaining` needs at least one. The serialized `message` and
`handoff` together are limited to 8,192 bytes. Its stamp is checked locally, not transferred.
The recipient sees an explicitly unverified parent summary with source,
alias and logical turn. Never include secrets, private paths, transcripts
or raw tools. The structural checks cannot recognize all sensitive text.
The parent tool call and destination session may retain what you submit.
The parent model needs the switch stamp in eligible receipts and inspections.
Operator copies of delegation inputs and results omit that stamp and withhold
the handoff and its task; this is not erasure of the parent session or a
filter on arbitrary prose. If no safe summary is available, don't switch.

A proven no-input refusal can restore the prior session once the owner
has drained. A crash during preparation, before the delivery fence, does
not replace the committed session or consume a turn. If cleanup is
unconfirmed, the instance remains blocked. After the host
records that delivery may begin, an uncertain outcome consumes a turn and
blocks automatic resumption. Never retry a suspected partial action without
checking the result. Inspect the committed and pending choices separately;
individual background jobs retain their own selection and reported usage.
Missing spend is unknown, not free. A native max-turns checkpoint can run
only in that same generation, under the original deadline and as part of
the same logical turn. If the first native turn left no resumable session,
the checkpoint fails rather than replaying the handoff.

**Downgrade:** back up configuration and private state together before
opting in. Older readers reject `@choices` and can reject the private
registry even after close: terminal records are retained. Quiesce work and
use a compatible snapshot of both the registry and job store if rollback
is necessary. Never strip unknown fields, delete a live owner or replay a
turn from a backup. Reconcile external effects separately.

### Antigravity CLI profiles

A saved profile whose `model` is `"@antigravity-cli"` runs through the official,
unmodified [Antigravity CLI](https://antigravity.google/docs/cli/reference)
(`agy`) over ACP instead of the built-in runtime, through the same
`Agent` and `AgentManage` tools, instance registry and background jobs. The
`@` keeps the value apart from every model reference and model choice name,
and earlier versions refuse the file rather than run the profile natively.

```json
{
  "subagents": {
    "enabled": true,
    "antigravity": { "command": "/absolute/path/to/agy", "roots": ["/absolute/worktrees"] },
    "models": [
      { "name": "hydrogen", "model": "@antigravity-cli", "antigravityModel": "gemini-4-hydrogen", "label": "Gemini 4 Hydrogen",
        "antigravityEfforts": { "low": "gemini-4-hydrogen-low", "medium": "gemini-4-hydrogen-medium", "high": "gemini-4-hydrogen-high" } },
      { "name": "example", "model": "@antigravity-cli", "antigravityModel": "example-model-1" }
    ],
    "definitions": [{
      "name": "gemini-builder",
      "description": "Implements a well-specified change in the given folder.",
      "promptPath": "prompts/gemini-builder.md",
      "model": "@antigravity-cli",
      "antigravityMode": "accept-edits",
      "antigravityDefault": "hydrogen",
      "effort": "high"
    }, {
      "name": "gemini-reader",
      "description": "Reads a folder and answers questions about it.",
      "promptPath": "prompts/gemini-reader.md",
      "model": "@antigravity-cli",
      "antigravityMode": "read-only",
      "antigravityChoices": ["hydrogen"],
      "effort": "low"
    }]
  }
}
```

**Setup.** Install the official `agy` **1.5.32 or newer** on macOS or Linux
and sign in separately under the service account. Discovery and every turn
require a stable `major.minor.patch` version and ACP v1 with `turnUsage`,
`session/resume` and `session/close`. Newer releases, including new major
versions, must pass the same checks. Missing versions, prefixes, prereleases
and build suffixes are refused. Without an absolute
`subagents.antigravity.command`, the first `agy` on the service `PATH` is
used. Trust that executable and its installation directory: version negotiation
is not signature verification. `mono-agent doctor` does not run it.

Every launch, including model discovery, starts with
`agy acp --disable-telemetry --sandbox --include-default-customizations=false`.
There is no headless fallback, separate login probe or change to the account's
telemetry setting. The deprecated saved `enableTelemetry` field does not
establish server telemetry status; the launch flag is mandatory regardless
of that value. Disabling server telemetry does **not** prevent the CLI
from authenticating, sending your task and workspace context for inference,
retaining its own history or spending quota. mono-agent retains its usual
local accounting. It never needs a Google token or API key.

**Saved policy.** Before launch and before delivering work, mono-agent reads
only the CLI's [documented settings](https://antigravity.google/docs/settings/?tab=cli)
at `~/.gemini/antigravity-cli/settings.json` in that same service `HOME`.
It must exist, be valid UTF-8 JSON (at most 128 KiB, no duplicate keys), be
user-owned, regular and single-linked, and be accessible inside any configured
sandbox. Use a canonical home and user-owned directories without symlinks or
group/other write access. Settings values are not copied into prompts or
reports. mono-agent does not edit the file, grant trust or change permissions.

- Use account sign-in, `useG1Credits: false`, `allowNonWorkspaceAccess: false`
  and `toolPermission: "request-review"` or `"strict"`. Omitting these three
  settings uses the safe CLI defaults. Strict can prevent even reads. Unknown
  settings, alternate providers, custom scripts or sandbox proxies, unsandboxed
  allow rules and ambiguous or changed policy are refused, not reset.
- `subagents.antigravity.deny` is file-only. Each rule must already appear
  **exactly** in the CLI's saved `permissions.deny`; mono-agent neither merges
  lists nor infers coverage from broader rules. Operator command-regex rules
  cannot be verified. The CLI applies its own
  [permission ordering](https://antigravity.google/docs/permissions/?tab=cli)
  (deny before ask before allow), including rules for preapproved tools. These
  are global settings, not per-run grants. Only use a profile if the service
  account's existing policy fits it. This check is not a lock against another
  process modifying the file or an independent audit of CLI enforcement.

**Approved models.** A `subagents.models` row with model `"@antigravity-cli"`
approves one Antigravity model: a `name`, an `antigravityModel` and an optional
`label`; at most 32 such rows. A row has no default and no effort: `default`
on such a row is refused.
`antigravityModel` is an exact `agy` model ID, used exactly as written, or,
with `antigravityEfforts`, a model ACP lists at several efforts, each
mapped to the exact ID that runs it, for example
`{ "low": "gemini-4-hydrogen-low", "high": "gemini-4-hydrogen-high" }`. That
mapping is what the model supports, not a setting: the shared choice has no
effort. They share the name space of built-in model choices but are never
built-in routes, and a built-in profile can't use them. A profile uses all of
them, or `antigravityChoices` names a subset. A profile that can use one model
runs it by default; one that can use several must name its default with
`antigravityDefault`, never taken from the list order, so approving a second
model asks each profile that uses all of them to pick one. Its own `effort` is its default effort,
among those its default model supports (else that model's lowest), so two
profiles can share one model at different efforts. A profile can instead pin
one exact `antigravityModel`; without either it runs Antigravity's own default
model. The earlier `antigravityRates` key is refused: pricing is automatic. In
Settings → Subagents → Approved models, the model picker offers
**Antigravity** beside **Native**. Switching to Antigravity or opening a
saved Antigravity choice automatically requests a listing if the picker
has no recent usable one. The agent reads model IDs in a fresh ACP session
and closes it without a prompt, history listing or selector change.
It runs with the same startup flags and settings checks (an empty private
folder, at most 15 seconds, 64 KiB of stdout and 256 KiB of stderr) inside
the running agent's effective sandbox, including the protection it keeps for
earlier background jobs. When that boundary is unavailable nothing runs.
One listing runs at a time per agent and every console asking meanwhile
shares it. The picker can retry
a transient failure while open. Loading the page or reading the file does
not start a listing. Rows are untrusted; nothing is approved until you add a model
and save through Review. A model a profile uses can't be removed.

**Modes.** `antigravityMode` is the operator's alone and never chosen per
call, from least to most permissive:

| Mode | ACP selection | What it means |
| --- | --- | --- |
| `read-only` | `default` plus required saved denies | Requires all six entries `write_file(*)`, `command(*)`, `mcp(*)`, `execute_url(*)`, `download_url(*)`, `read_url(*)` before launch. Reads can still need approval. A permission-rule boundary, not OS isolation. |
| `accept-edits` | `accept-edits` | Workspace edits can proceed. Existing CLI permissions still apply. |
| `auto` (default) | `auto` | The CLI can approve commands and access outside the selected folder. If Auto isn't offered or isn't confirmed, the task isn't sent. |
| `skip-permissions` | `default` with `--dangerously-skip-permissions` at launch | High risk, explicitly reviewed operator choice only. Not eligible with operator denies, saved asks or denies, or strict permissions. Never rely on this mode for isolation. |

The host never approves a permission request, saves a permission choice or provides
ACP filesystem, terminal or MCP access. This cannot intercept actions the CLI
already permits without asking. `--sandbox` requests the CLI terminal sandbox;
it does not confine the entire agent or prove terminal containment is available.
No mode lifts this agent's sandbox, protected folders or blocked tools: a `read-only` profile
honors agent-wide or shared blocks on `Write`, `Edit`, `Bash`, `Exec`,
`WebFetch` and `WebSearch` through its deny rules; any other block on a tool
Antigravity runs itself refuses the profile.

**Model and effort per call.** `Agent` and an `AgentManage` message may name
an approved model (by choice name) and, as a separate field, an effort
(`none`, `low`, `medium`, `high`, `xhigh`, `max`), independently or together,
foreground or detached. Omitted on a new subagent they are the profile's
default model and effort; omitted on a follow-up they are the instance's last
model and effort. A model listed at several efforts runs as the exact ID of the
chosen effort, and only efforts it supports are accepted. An exact ID that
names its effort (verified: `gemini-4-hydrogen-low`, `-medium`, `-high`,
`-xhigh`) runs at exactly that effort, so changing only its effort selects an
approved sibling. Naming the model already running keeps its effort. Another
model, on a new subagent or a follow-up, starts at the profile's default effort
when it supports it (an exact ID with no known efforts takes the profile's
effort as given), else its lowest, never the previous model's effort.
An unapproved choice, a built-in choice, an unsupported effort or a sibling
that isn't approved fails before anything runs, and a follow-up stays in the
same conversation on its new model. A follow-up chooses only among the models
it started with that the current configuration still approves under the same
name for the same ID, and only the efforts that still map to the same exact ID:
a renamed or swapped choice, a revoked current model, or a revoked current
effort (also when the call names the same model again) fails before the turn
is admitted, never falling back to another effort, while changing only the
effort to one still approved runs.

**Working folder.** Omit `workdir` to inherit the parent's working folder,
or pass an absolute path to an existing directory. A persistent child keeps
its original folder. For example, when the parent works in an authorized
workspace at `/absolute/worktrees/example`, both calls below can use it
even if it contains `.mono-agent/`:

```js
Agent({ name: "gemini-builder", prompt: "Check the example." })
Agent({ name: "gemini-builder", workdir: "/absolute/worktrees/example", prompt: "Check the example." })
```

Both the requested and resolved paths must be inside
`subagents.antigravity.roots` (default `runtime.workspace`) and pass native
child-folder checks, including read and write access and `denyWrite`. Even
`read-only` needs an eligible folder; that mode limits CLI operations, not
folder admission. The sandbox base directory is not itself a write grant.
A private store such as `.mono-agent/` or a job or session directory cannot
itself be selected, including through a link. File-backed CLI instructions
must be readable, unlinked, at most 64 KiB and not private state or credentials.

**Review the files you share.** Google may process files Antigravity can
access, not just the prompt. Folder selection is not confinement: refusing a
private store as `workdir` does not hide it from a process working in its
parent. Native sandbox protections still apply to protected descendants,
not automatically to all of `.mono-agent/`, memory, artifacts or `.env`.
Without a host sandbox the process runs with the host account's filesystem
access. Even credentials and private state may be accessible. Use a separate
project folder and appropriate host protections for sensitive work.

Retained ProcessJobs roots normally require a native sandbox even with
`sandbox.mode` off or omitted. Only the validated trusted-host exception
(`processJobs.unsafeAllowUnprotectedState` with explicit sandbox off) removes
that requirement and exposes even job state. If the registry or required
protection cannot be verified, the task is refused.

**Launch.** Each turn owns one supervised process group, with the same gate,
stop and cleanup rules as background commands. Only `PATH`, `HOME`, `USER`,
`LOGNAME`, `SHELL`, `LANG`, `LC_ALL`, `LC_CTYPE` and `TMPDIR` are inherited;
`TERM=dumb` and `NO_COLOR=1` are set. No provider keys, extra roots or parent
servers are supplied. A required agent sandbox must actually wrap the process;
the all-network sandbox runner that creates a separate process group is
refused. A workspace-only read policy that hides the saved CLI settings also
prevents launch, and a network-disabled process cannot reach Google. The host
neither widens these policies nor retries an unwrapped task.
The folder cannot contain or be inside `~/.gemini`. The built-in runtime's
tools, skills, MCP servers and `maxTurns` do not transfer to the CLI.

The host negotiates ACP v1, opens the exact session, then sets the listed
model, its supported thought level when applicable, and the profile mode.
It checks the returned selectors and updates. Only after these checks (within
30 seconds) does it send one `session/prompt`, as a single non-command text
block with an escaped task. Slash-command prompts are refused.

**Output safety limits.** A single edit can carry old and new file contents,
arguments and tool results together, even when the answer is short. The host
processes task output as a stream, with these separate ceilings:

| Resource | Maximum per task exchange |
| --- | --- |
| One ACP frame (one JSON line, excluding the final LF) | 16 MiB |
| Standard output, including line endings | 128 MiB |
| Standard error (diagnostics counted but not shown) | 4 MiB |
| Frames, including setup and close | 131,072 |
| Distinct tool calls, not individual updates | 1,024 |
| Final answer, before trimming or display limits | 4 MiB of UTF-8 text |

Each frame also allows up to 64 nested JSON containers and 131,072 structural
characters (braces, brackets, commas and colons **outside** strings). Large
text fields do not spend this structural budget. The separate model-listing
limits above and the smaller preview, parent-result and job limits still apply.

If a task crosses a ceiling, the host stops the exchange and reports the
resource, observed count and limit, not the offending data. An incomplete
exchange is **not** a certified answer. Work may already have changed files.
Inspect the workspace and instance before continuing. For a large frame,
request smaller edits or tool results; for cumulative output or frame count,
split the task. For an answer limit, request a shorter summary. The host
does not automatically retry the task.

**Tool previews.** For a successful tool call, the web console can receive a
short, redacted input (such as a file path or command) and result (such as
text or a diff). They arrive together at completion, not while permission
is pending. Either can be absent: the CLI need not send these fields, and
unknown or sensitive data, reasoning, denied calls, errors and cancellations
get no preview. These are untrusted excerpts, not proof of effects or a
complete transcript. They can include workspace content. The host limits
input to 256 bytes, output to 512 bytes and all previews to 64 KiB per turn.

The console can retain previews with the original call or background job
card. They do not enter the parent model's tool result, job output, wake or
handoff. The agent keeps a small in-memory cache for web job updates, not a
second copy on disk. A preview that never reached the console may be lost
after eviction or an agent restart. Upgrade agent and console together.

**Continuity.** The owner-only ACP binding pins the instance incarnation,
working folder identity, settings fingerprint, profile, executable and remote
session. Each follow-up starts another protected process and uses
`session/resume` for that ID, with no transcript replay. It never substitutes
a fresh session, even on failure. Close and recreate instances with earlier
headless bindings, changed settings or a replaced CLI. Success requires an
answer, `end_turn`, successful `session/close` and confirmed clean process
exit. Otherwise the session can require recovery or close. Closing an
instance retires its local binding, not provider history.

**Cancellation.** When the host sends `session/cancel`, it marks outstanding
tool progress as unsuccessful and answers permission requests with `cancelled`.
This does not prove a tool stopped or undo its effects. If the prompt replies
`cancelled`, the host can close the session without waiting for individual
tool results. A racing `end_turn` still needs those results. Cancellation
never certifies a delivered turn's continuity. Cleanup is best effort within
the host's deadline; revocation still stops the owned process group.

**Unsupported.** AskParent, steering (`unsupported`), a call-time mode,
authoring with `systemPrompt`, salvage, the max-turns wrap-up, and
Windows.

**Usage and cost.** The prompt result's `usage` is per turn. It is counted
once, including on failure, never summed with duplicate `turnUsage` updates
or context occupancy. Thought tokens are included in output. A last usage
update without a final total is a known minimum; a killed process may report
nothing. When cache inclusion cannot be determined, only a lower bound on
uncached input is counted and total cost stays unknown. No extra inference
or history query is used to reconstruct missing usage.

An estimate uses the selected exact ID's verified catalog model
(`gemini-4-hydrogen-low`, `-medium`, `-high` and `-xhigh` price as
`google:gemini-4-hydrogen`), or an exact unambiguous catalog match. It is not
a bill or proof of a backend model. Missing rates or usage, request-size tiers
on a whole-turn aggregate, unreported billable cache writes or inconsistent
counters keep cost unknown or partial. Reported spend counts in the existing
foreground, background, instance and analytics totals.

## Built-in tools

These tools need no extra capability config (coverage: `config` — they exist by default on the supporting runtime; you gate them):

| Tool | Purpose |
| --- | --- |
| `Read` | Read a file (text, images, PDFs, notebooks). |
| `Write` | Create or overwrite a file. |
| `Edit` | Exact-string replacement in a file. |
| `Glob` | Match files by glob pattern. |
| `Grep` | Search file contents. |
| `Bash` | Run a command string through a clean non-interactive Bash. |
| `Exec` | Run one executable directly with an argv array and no shell parsing. |
| `NodeRepl` | Evaluate JavaScript in a run-scoped Node.js REPL. |
| `WebFetch` | Deterministically decode and locally extract one public URL, with explicit opt-in browser rendering. |
| `WebSearch` | Search via explicit Ollama or SearXNG, ChatGPT-subscription Codex app-server, or keyless public fallbacks. |

These are gated by `tools.allowedTools` / `tools.disallowedTools`. Deny always wins, and listing the same tool in both is rejected at validation time. Mono-agent-managed built-ins are provided by the Pi runtime's managed tool seam on every route. See [Tool Policy](/tools/policy/) for the full allow/deny semantics, plus [MCP tools](/tools/mcp/) and the [sandbox](/tools/sandbox/) for process and network confinement.

```json
{
  "tools": {
    "allowedTools": ["Read", "Glob", "Grep", "WebFetch", "WebSearch"],
    "disallowedTools": ["Bash", "Write", "Edit"]
  }
}
```

Configure `tools.allowedTools` and `tools.disallowedTools` as JSON arrays.

:::note
An **omitted** `allowedTools` (or `["*"]`) allows **every** tool subject to `disallowedTools` — the allow-all default. Listing specific names narrows to those; an **explicit empty** `[]` allows none (a deliberate chat-only agent). Add names to `disallowedTools` to subtract from the open default without switching to a full allowlist.
:::

These are the normalized policy semantics. The Pi tool layer enforces them: `allowedTools` (with the `"*"` allow-all sentinel) selects the built-in tool set and skill reads, and `disallowedTools` is the deny-wins filter applied to that final set. MCP tools are gated by the same tool-output, sandbox, and approval machinery but are not re-filtered through the built-in allow/deny list. See [Tool policy](/tools/policy/#allow-all-by-default).

## Exec and Bash

Use `Exec({ executable, args, workdir?, timeout_ms?, max_output_chars?, background? })` for
ordinary commands. It calls the executable directly, so every argument stays
literal: no shell expansion, redirection, command substitution, pipelines, or
quoting ambiguity. Use `Bash` only for commands that genuinely require shell
syntax.

`Bash` launches `/bin/bash --noprofile --norc -c`, pins `BASH_ENV` and `ENV` to
`/dev/null`, and removes inherited Bash functions/startup-option variables.
This avoids interactive aliases, user profiles, exported functions, and shell
startup hooks changing an agent call. Its public `timeout_ms` is exact
milliseconds.
The old `timeout` field remains temporarily compatible—values up to 600 retain
the historical seconds interpretation and larger values mean milliseconds—but
every use emits a deprecation warning.

Both tools share one loss-aware process runner. It:

- spawns a detached process group without an extra shell;
- enforces abort and timeout with `SIGTERM`, then `SIGKILL` after a one-second
  grace period;
- bounds stdout and stderr together at 8 MiB before applying the smaller
  model-facing output cap;
- preserves partial stdout/stderr on non-zero exit, signal, abort, timeout, and
  overflow;
- returns sandbox preparation and cleanup failures as structured tool errors;
- records structured status, exit code/signal, duration, byte count, timeout,
  and truncation metadata without copying the command or argv into timing
  telemetry.

`background` is absent from both schemas unless an enabled engine-turn host
injects an available process-job controller for the exact request. With no
controller, schemas and foreground behavior are unchanged. With one,
`background: true` hands the already sandbox-prepared command to the host and
returns an opaque job id without waiting for completion. The host preserves the
same command/shell semantics, owns cleanup after the inherited POSIX process
group exits, and wakes the originating Slack, Telegram, or web conversation
through a normal tool-capable turn. Commands that daemonize into another group
or session are unsupported. Usage guidance travels with the capability: when the
controller is present the schema line, the start result, and the system prompt's
session block all tell the agent when to background a command and that it must
wait to be woken rather than poll. See [Background process jobs](/tools/background-process-jobs/)
for configuration, limits, supported origins, recovery, and operator access.

These are macOS-facing tools. Prefer portable commands or feature-detect flags
instead of assuming GNU variants of `sed`, `date`, `stat`, `xargs`, and similar
utilities.

## NodeRepl

`NodeRepl({ code })` uses Node's built-in [`node:repl`](https://nodejs.org/api/repl.html) default evaluator. Mono-agent lazily starts one child REPL for a run and reuses it for later `NodeRepl` calls in that run. Variables, the module cache, `_`, and `_error` therefore persist between calls; the child is destroyed when the run ends, so the next run starts clean. The evaluator supports multiline JavaScript, top-level `await`, Node built-ins, `console` output, and `require()` of packages already installed for the workspace.

This is code execution, with the same filesystem, process, and network authority as `Exec` and `Bash`. The child goes through the same sandbox preparation seam and configured SRT policy. With no active sandbox it runs on the host; with native SRT it receives the configured roots, deny-write rules, and network policy. A fixed 120-second evaluation timeout, abort, child exit, or hard output overflow kills the child and resets its state before a later call. Normal results use the existing tool-output cap.

The host and REPL child communicate through random-token, length-prefixed JSON
frames on ordinary stdin/stdout. Console output is captured separately from
protocol frames. This works through sandbox wrappers that forward standard
pipes and avoids relying on Node's special IPC file descriptor.

`NodeRepl` is intentionally small: it has no session ids, persistent history, reset command, terminal emulation, or package installer. Use `Bash` for shell commands and install dependencies before the run. REPL dot commands such as `.save` and `.load` are not a supported tool interface.

## Tool-output bloat guard (auto)

Tool results are truncated at a 256KB budget so a single oversized result cannot blow up the context window or the model's reasoning. When a text-only result exceeds the budget, the guard keeps a UTF-8-safe 60/40 head/tail sample inside a new balanced untrusted-content frame. A host notice says that the omitted middle may contain more content, so the retained tail is not mistaken for the source ending. Image, binary, and mixed payloads retain the summary-only fallback.

Before rewriting the result, the guard offers every original block to the configured app's per-run artifact sink. Successful files land as owner-private files under `artifacts.dir/tool-output/<runId>/`; only returned paths appear in the summary. A missing or failed sink is reported as `persistence unavailable` and never fails the tool call. These files contain raw, untrusted payloads: keep the artifact directory access-controlled. The configured app's hourly artifact sweep owns each run directory under the existing `artifacts.retention` age/count/dry-run policy. A directory associated with a `running` or uncertain summary, or modified within the last sweep interval, is kept; an aged orphan needs no tool-history record to be removed. Tool-history retention still owns only lifecycle rows and tombstones, not these files.

Images get a separate, larger budget than text so vision payloads are not clipped at the text limit.

The per-tool caps that fire well before that budget — `max_output_chars` on Bash, Exec, NodeRepl, Read and WebFetch, and the line/char limits on Grep and Glob listings — spill through the same per-run sink. When a result is trimmed, the full output is written to `artifacts.dir/tool-output/<runId>/` and the retained text ends with `Full output saved to: <path>` so the agent can `Read` it or narrow its request. Without a sink the notice omits that line rather than naming a file that was never written.

This guard is always on (coverage: `auto`). You do not enable it; you only choose where artifacts are written:

```json
{
  "artifacts": {
    "dir": ".mono-agent/artifacts"
  }
}
```

Configure `artifacts.dir` in JSON.

## Usage & cost tracking (auto)

Each run collects per-turn usage, cost, and cache metrics as events for its JSONL artifact. Pi catalog estimates delegate to Pi's native cost calculation, including request-wide pricing tiers and cache-write rates. Before persistence, non-numeric values under sensitive-looking object keys are redacted; numeric values under matched keys are retained; retained free text is scanned for a closed set of high-confidence credential shapes. The recorder applies a 4,096-byte default cap per string, writes an empty start snapshot, schedules best-effort `running` checkpoints after 25 new events or five seconds from the first uncheckpointed event, and queues the terminal snapshot after any scheduled checkpoint. It replaces the events and summary files separately rather than appending or fsyncing a journal, so a crash can preserve the last successful prefix while losing the unscheduled or failed-write tail. This is automatic (coverage: `auto`) — it rides on the same `artifacts.dir` and needs no separate flag. See [Artifacts & traces](/observability/artifacts-and-traces/) for the complete write-boundary and stale-reconciliation contract.

Related per-turn timing also lands in the JSONL: a `provider_bridge_latency` event separates provider/tool/IO time from harness overhead, and per-tool `tool_timing` events carry `execution_ms`. See [Artifacts & traces](/observability/artifacts-and-traces/) and the [CLI reference](/observability/cli-reference/) for reading these.

## Context compaction (Pi bridge-driven, configurable)

Pi's native checkpoint and overflow compaction is disabled by mono-agent so only
one guarded policy runs. Summary preparation preserves bounded tool-result heads
and tails and distinguishes confirmed built-in file changes from failed attempts.
Empty, malformed, aborted or output-truncated summaries retain the original
context. Thresholds, tail size and output budgets are unchanged.

`context_compaction.accounting` records operation duration, policy, comparable
transcript/full-request estimates, tail estimate, summary text token estimates,
appended file-metadata bytes and omission counts. Each summary request has its own
ID, ordinal, status, duration and provider usage/cost when available, including
requests whose summaries are rejected. Unknown values are `null`; estimates use
`tokenCountsExact: false`. Accounting excludes prose, paths, arguments and raw
cache keys. The recorder preserves boolean exactness and null summary/tail
estimates through closed, typed redaction exceptions; strings under these field
names remain redacted. With `providers.piNative.promptCacheDiagnostics: true`, assistant
payload and usage events share request IDs; the prompt-cache summary script shows
compaction boundaries and separates assistant and summary cost. Fingerprint
changes do not prove cache misses, and delta/unsupported prefix comparisons remain
unknown. Summary requests keep Pi's existing disabled-cache setting.


Compaction is delegated to the active provider bridge rather than hand-rolled in the runtime. On the engine-turn adapter, the bridge owns the decision in all three cases:

- **Proactively** — before a turn when the request reaches the proactive
  trigger: near the running model's context window, or the absolute
  `maxInputTokens` ceiling (default 400,000 tokens) on large-window models.
- **Mid-run** — between completed model/tool rounds of a single turn, so a long
  tool-using run that crosses the trigger while it is still working compacts
  then instead of drifting until the turn ends. The check runs at Pi's own
  durable checkpoints, which are only reached once a whole tool batch has
  finished, and the compaction is applied inside the same run: it never starts a
  second agent run, appends a user message, consumes queued steering input, or
  splits a tool call from its result. The summary itself is a separate paid
  provider request. Guards keep it cheap — at most one attempt in flight, at most one
  evaluation per completed round, a re-check of the trigger before a summary is
  requested, no summary at all when the retained recent messages already hold
  nearly all of the context, and required fresh assistant progress plus
  meaningful growth before any further attempt.
- **Reactively** — if a turn still overflows, it compacts and re-prompts once
  only after the rebuilt context preview proves a positive reduction. A
  non-reducing compaction is cancelled before persistence and is not sent back
  to the same model unchanged.

The window auto-tracks whichever model is actually serving the request. Numeric
provider overflow limits become learned ceilings; a generic overflow temporarily
lowers the process-local ceiling to 90% of the failed request estimate. If the
provider metadata is persistently wrong, set `runtime.compaction.contextWindowOverride`.
The runtime still cannot make a malformed model definition, one individually
oversized prompt, or a provider failure compactable; unrecovered overflow remains
an explicit `context_limit` and advances through configured fallbacks.

Every run reports `context_compaction_applied`:

| Value | Meaning |
| --- | --- |
| `true` | Compaction fired this run (before the request or mid-run). |
| `false` | Enabled but not needed. |
| `null` | Compaction disabled (or the bridge does not support it). |

Pi diagnostics also report the full proactive request estimate and fixed
overhead components on every check, plus `context_compaction_reactive_attempted`,
`context_compaction_tokens_after`, and `context_compaction_reduced`. Mid-run
activity is reported separately as `context_compaction_midrun_armed`,
`context_compaction_midrun_attempts` and `context_compaction_midrun_applied`. If the
request still exceeds the primary model's window, the run is classified as
`context_limit`; the fallback router may then try the next configured model.

This is automatic and configurable on the engine-turn adapter. Defaults resolve against the effective context window `W`: trigger ratio `0.95`, safety headroom
`clamp(floor(W × 0.10), 16000, 48000)`, absolute ceiling `maxInputTokens`
`400000`, retained context
`clamp(floor(W × 0.10), 4000, 20000)`, summary output
`clamp(floor(W × 0.08), 2000, 16000)`, and minimum proactive savings
`clamp(floor(W × 0.10), 4000, 20000)`. The adaptive summary target reaches 16,000
at a 200,000-token effective window. Configure overrides in the agent's
`runtime.compaction` config; there are no compaction environment variables.
See [Sessions & concurrency](/runtime/sessions-concurrency/) for how sessions persist, and [Fallback & failover](/runtime/fallback/) for window changes across the fallback chain.

### Absolute compaction ceiling

The proactive trigger (before a turn and at mid-run checkpoints) is
`min(floor(W × triggerRatio), W − safetyHeadroom, maxInputTokens)`. With default
settings, windows up to about 444,000 tokens already trigger at or below 400,000,
so the ceiling changes nothing for them. A 272,000-token window still triggers
at 244,800 (90%) because of the safety reserve. With the ceiling disabled, a
1M window reaches 950,000 rather than the old 900,000. On windows where the
ceiling binds, context compacts there rather than near the requested percentage
of the window. Without a ceiling, a multi-day conversation on a 1M-window model
grew past 500,000 tokens without compacting, and every
request carried that whole prefix. A 1M-window conversation now compacts at
about 400,000 tokens. It drains to the summary (targeted by `summaryMaxTokens`), the
retained tail (`keepRecentTokens`) and the fixed request overhead, using the same
guards as every other proactive compaction.

The ceiling is a soft trigger only. It never refuses a request, and it never
changes the usable window, the output reserve, `contextWindowOverride` or reactive
overflow handling. It is never reported as `context_limit`, so it cannot cause a
fallback to a larger-window model. If a compaction cannot get under the ceiling
because savings are too small, nothing can be cut or the summary fails, the turn
proceeds as before. The minimum-savings, failure-cooldown and mid-run growth
guards then limit retries. When the stable fixed overhead (system prompt, tool
schemas and current turn) plus `summaryMaxTokens + keepRecentTokens +
minSavingsTokens` would not fit under the ceiling, the trigger for that run is
raised to that sum. It is never raised above the window-derived trigger. Without
this, every turn would arm again and pay for a summary that could not save
enough.

The trade-off is deliberate: large-window conversations compact more often. Each
compaction replaces the cached prompt prefix, so the next request rebuilds the
provider prompt cache, and the summary is a separate paid request. Set a larger
value (for example `"maxInputTokens": 600000`) for one agent to compact later, or
`"maxInputTokens": 0` to turn the ceiling off and keep only the ratio and
safety-headroom trigger. Explicit values other than 0 must be 32,000–10,000,000.

Each proactive check reports `context_compaction_trigger_tokens`,
`context_compaction_trigger_source` (`ratio`, `reserve`, `max_input_tokens`, or
`max_input_tokens_floor` when the overhead floor raised the ceiling),
`context_compaction_max_input_tokens` (`0` when disabled) and, when raised,
`context_compaction_trigger_floor_tokens`.

Ordinary Codex history and split-prefix requests guide visible output separately from the
provider output cap, which also includes reasoning where supported. Ordinary
pre-turn and mid-run cuts under strict continuity recording can retry one
truncated part with a tighter visible target. An incomplete reply never commits
under strict recording; if a cut still fails, the runtime and console distinguish
truncation from a complete summary that exceeded the composed text budget.

## Web research and WebFetch retry

`WebSearch` supports explicit Ollama Web Search, a loopback SearXNG companion, structured
ChatGPT-subscription Codex app-server search, and deterministic keyless
fallbacks. Named modes never fall back; `auto` tries explicitly configured
Ollama → configured SearXNG → Codex → keyless. It enforces a configurable hard
budget of four actual provider requests per logical run by default, advances
immediately past a provider cooldown, and tells the model to fetch returned
URLs instead of sleeping or retrying. `WebFetch` performs
local Defuddle/Readability/Turndown extraction for HTML,
plus JSON, feed, PDF, and text handling. Optional `agent-browser` rendering is
off by default and is a config-level capability ceiling.

`WebFetch` retries transient network failures and HTTP 408/425/429/5xx in-tool
with bounded backoff and `Retry-After` handling. This keeps the model from
burning reasoning rounds re-issuing a fetch that failed for a momentary network
reason. Explicit `render: "always"` is browser-first; automatic rendering is
limited to sparse successful HTML. Browser failures and access challenges are
reported honestly and never used to bypass authentication, CAPTCHA, Cloudflare,
robots/access controls, or site policy. Automatic rendering is never attempted
for HTTP failures or non-HTML content.

See [Local-first web research](/tools/web-research/) for the backend, extraction,
isolation, and config contract.

:::tip
This is distinct from provider request retries (`providers.piNative.piMaxRetries` / `maxRetryDelayMs`: SDK retries before a response starts and mid-stream request re-sends), which retry the model call itself. WebFetch retry is local to the tool's HTTP request. See [Fallback](/runtime/fallback/) for provider-level retry and failover.
:::

## Tool scheduling (code-only)

Pi defaults to safe parallelism. Invoked independent read-only tools and `Agent`
calls may overlap even if stateful tools are merely offered. An invoked `Write`,
`Edit`, `Bash`, `Exec`, `NodeRepl`, `Monitor`, `AgentManage`, `AskParent`,
`StructuredOutput`, MCP, or unknown tool is exclusive: it waits for earlier
admitted calls, then blocks later calls until its result settles. A background
process job or detached Agent releases admission on its started receipt, not
when the detached work finishes; separate job and child limits still apply.
Calls waiting behind the gate already have Pi's durable `effect_pending` intent
and emitted `tool_execution_start`: a visible “running” state and its duration
include time waiting for admission, not just execution time. If interrupted
before admission, non-replay-safe calls recover as interrupted, not re-executed. A host can also force every tool to run sequentially:

```ts
const runtimeOptions = {
  piToolExecutionMode: "sequential", // default: "safe-parallel"
};
```

There is no config-file or CLI key for this (coverage: `code`). The retired
`piToolParallelismMode` key is rejected. Migrate `one-at-a-time` to
`piToolExecutionMode: "sequential"` and `all` to `"safe-parallel"` (the default).
Tool scheduling is independent from Pi's one-at-a-time user steering/follow-up
queue.

See [Programmatic composition](/programmatic/composition/) for where
`runtimeOptions` is supplied.

## Coverage at a glance

| Capability | Coverage | How |
| --- | --- | --- |
| Built-in tools | `config` | `tools.allowedTools` / `tools.disallowedTools` |
| Bloat guard (256KB + artifacts) | `auto` | Built in; artifacts to `artifacts.dir` |
| Usage/cost tracking | `auto` | Recorded in JSONL artifacts |
| Context compaction | `config` + `provider` | `runtime.compaction.*`; bridge-driven Pi compaction |
| Web research | `config` + `auto` | `tools.web.*`; extraction/retry built in |
| Tool scheduling | `code` | `runtimeOptions.piToolExecutionMode` |
