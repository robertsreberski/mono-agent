---
title: "Cron"
description: "Schedule timezone-aware agent turns, author jobs in config or Markdown, and deliver successful results without an external cron daemon."
sidebar:
  order: 7
---

The cron channel fires scheduled prompts at the agent's responder on a timezone-aware five-field schedule. Jobs run on an **in-app scheduler** — no system `cron`, `crontab`, or `launchd` is involved, so the agent just needs to be running. Jobs can be declared inline in config and/or as one `*.md` file per job in a folder; the two sources merge. Coverage: `config`.

In BuJo capture mode, `memory.capture.cron: false` skips automatic capture for
host-identified cron turns, including run-now. If Remember is enabled, the host
provides manual-write guidance in that turn's session context. Other turns retain
their configured capture behavior; see [capture and recall](/memory/capture-and-recall/).

## Enable operator controls from the console

On supporting agents, **Settings → Agent → Advanced → Capabilities → Enable cron controls…**
previews and saves only `cron.operatorActions.enabled: true`. Valid existing
inline or Markdown jobs are required, even if every job is disabled. It does not
create jobs, enable schedules, edit prompts or change runtime enable overrides.
Any non-empty `MONO_AGENT_CRON_*` environment override must be resolved in the
owner terminal. Save remains pending
until a fresh start; managed agents reuse confirmed Restart and foreground hosts
require stop/start. Older agents retain manual config guidance. The later **Run
now** and **Enable/Disable** job actions still require their own confirmation.

## What a cron job is

Each tick invokes the responder with the job's `prompt` text, exactly as if a message arrived on a channel. The result is produced inside the agent process. If you want a scheduled message to reach the user, prefer native cron notification with `notify: true`: the agent writes the final answer once, and the app delivers it to Telegram, Slack, or a new web-console conversation after the run succeeds.

### Proactive delivery from a cron turn

Set `notify: true` on a job to deliver its successful, non-empty final answer to Telegram, Slack, or the web console. The agent's **final answer is posted verbatim** — no second LLM turn — and recorded into history, so a user's reply resumes with it in context. A top-level Slack post is recorded against the thread it opens rather than the channel, so replies under two different posts continue two separate conversations; every other destination records against itself. The operator just writes the prompt; on a notify turn the harness auto-injects guidance telling the agent that its final reply is delivered as-is and how to stay silent.

**Destination resolution.** If `notifyConversationId` is set, it is used (`telegram:42`, `telegram:-1001234567890:12` for a Telegram forum topic, `slack:C123`, `slack:C123:1718.99` for a Slack thread, or the exact value `web:new`). A Telegram topic destination posts into that topic and records into the topic's own history; its chat must still be allowlisted. For cron, `web:new` appends every firing of the same job to one durable, assistant-only channel at `/agents/<sourceId>/cron/<jobId>`; it does not mint a thread per run. The channel remains as a historical tombstone if the job later disappears from config. `web:new` is explicit-only and never participates in destination inference. If `notifyConversationId` is omitted, the app infers the destination **only when exactly one** Telegram/Slack notify-capable candidate exists (from seen conversations plus the adapter allowlist). With 0 or 2+ candidates, delivery is skipped with a warning — it never guesses. Artifact-derived candidates are cached for 30 seconds after each scan completes. An artifact committed under a Telegram/Slack conversation id invalidates the cache immediately; runs using the default synthetic `cron:`/`webhook:` ids do not. Other artifact changes are picked up after cache expiry and the next scan completes. Delivery is best-effort: a failed notification does not change the cron job result. Web delivery makes one attempt against the running local console and has no retry queue or outbox.

**Rich reply outcome.** Cron notification is verbatim text-only. Attachments and
MCP Apps are not forwarded through the later notification hook and are never
reported as delivered. The answer text stays byte-for-byte unchanged, while the
run's `CronJobResult.replyPartOutcomes` retains one bounded sanitized terminal
failure per part (`unsupported_destination` for attachments and apps). The
config-first app persists them and writes one bounded outcome audit whether
notification is enabled or disabled. It does not claim that notification was
disabled, and the later notification attempt does not log the outcomes again.
At most 20 records are emitted; an off-contract overflow becomes one explicit
counted aggregate, and no path, URL, capability, integrity id, producer message,
or payload byte is copied into it. Restarted operator/web reads project the
same durable outcomes without changing the stored answer text.

**Model-exhaustion failure notice.** For cron jobs only, `notify: true` also enables a short one-line error notice when the run fails because **all configured models failed** (`provider_unavailable_exhausted`). This notice is sent only when `notifyConversationId` is explicitly set; failure notices never infer a destination. They are delivered verbatim with no second LLM turn, best-effort, and rate-limited per job by `notifyFailureCooldownHours` (default `6`).

**Failover attribution.** A notification whose run did not execute on the configured primary model carries one appended line naming the route that actually answered (see [Fallback & failover](/runtime/fallback/#who-sees-a-failover)). It is the only text the framework ever adds to an otherwise verbatim payload, and it appears only when a genuine route change happened.

**Staying silent.** On a `notify: true` run, the agent can call `FinishSilently({})` alone, without answer narration or attachments. This ends the turn with a host-recorded silent disposition; no notification is sent. If the tool is unavailable, reply with the reserved sentinel `NOTHING_TO_REPORT` (matched trimmed and case-insensitively, either as the whole answer or as its final line — never as a substring). An empty final answer is an `empty_response` failure, not a way to finish silently. Replying with the sentinel alone is the contract; a model that narrates first and ends with the marker is still treated as silent, and the run logs a warning so the off-contract answer stays visible. Suppression wins over attribution: a silent tick stays silent even when the run failed over.

The web console omits successful silent runs from its conversation feed, message
counts, previews and search. Their compact run history remains retained separately;
failed runs, real output and completed notification content stay visible. Existing
synthetic-only silent rows are hidden during upgrade and offline cache hydration.
Older truncated answers whose missing tail cannot be classified stay visible until
a current agent supplies authoritative evidence.

Notifying **multiple** or **other** conversations from one trigger is not a built-in: compose it from several cron jobs, each with its own `notifyConversationId`, or from a skill.

## Expression format

Cron expressions have exactly five positional fields:

```text
minute hour day-of-month month day-of-week
```

For example, `0 9 * * *` runs every day at 09:00. The default timezone is `UTC`; set an IANA timezone such as `Europe/Rome` when the schedule should follow local civil time. A seconds field and macros such as `@daily` are not supported. Hashed `H` fields are supported and stay stable across restarts and re-arms because each schedule is seeded from its job `id`; renaming the job intentionally changes that seed and can change its hashed slot.

When you select **Scheduled jobs (cron)** in the guided `mono-agent init` wizard, the expression is validated at the prompt. Its default is `0 8 * * *` at 08:00 UTC. The wizard scaffolds `cron/digest.md` only after the expression is accepted, then validates the effective folder—including any existing jobs that init will preserve—before making runtime model calls.

## Configuration

```json
{
  "cron": {
    "dir": "cron",
    "operatorActions": { "enabled": false },
    "jobs": [
      {
        "id": "daily",
        "enabled": true,
        "expression": "0 9 * * *",
        "timezone": "UTC",
        "prompt": "Post the morning summary.",
        "conversationId": "cron-daily",
        "notify": true,
        "notifyConversationId": "telegram:42",
        "notifyFailureCooldownHours": 6
      }
    ]
  }
}
```

| Key | Type | Required | Default | Notes |
| --- | --- | --- | --- | --- |
| `cron.dir` | string | no | `cron` | Folder of per-job `*.md` files (frontmatter metadata + prompt body). |
| `cron.operatorActions.enabled` | boolean | no | `false` | Permit explicitly confirmed run-now and runtime enable/disable actions through an agent operator endpoint. |
| `cron.jobs[]` | array | no | `[]` | Inline job definitions. Merges with `*.md` files in `cron.dir`; the merged set is limited to 64 jobs. |
| `jobs[].id` | string | yes | — | Unique job id, at most 256 UTF-8 bytes. Duplicate ids (across config and folder) are an error. |
| `jobs[].enabled` | boolean | no | `true` | Set `false` to keep a job defined but unscheduled. |
| `jobs[].expression` | string | yes | — | Five fields, at most 256 UTF-8 bytes: `minute hour day-of-month month day-of-week`; no seconds field or macros. `H` fields use the stable job `id` as their hash seed. |
| `jobs[].timezone` | string | no | `UTC` | IANA timezone (e.g. `Europe/Rome`) the expression is evaluated in; at most 128 UTF-8 bytes. |
| `jobs[].prompt` | string | yes | — | Text sent to the responder on each tick. |
| `jobs[].conversationId` | string | no | per-tick | Share memory/history across ticks (see below); at most 512 UTF-8 bytes. |
| `jobs[].maxRunMs` | number | no | `1200000` | Per-job watchdog in milliseconds. |
| `jobs[].notify` | boolean | no | `false` | Deliver the successful final answer via native cron notification. |
| `jobs[].notifyConversationId` | string | no | inferred if exactly one destination | Destination conversation id for native notification. Use exact `web:new` to create a new CRON-marked web conversation; web is never inferred. |
| `jobs[].notifyFailureCooldownHours` | number | no | `6` | Per-job cooldown, in hours, for all-models-failed error notices on `notify: true` jobs. |
| `jobs[].model` | string | no | `runtime.model` | Per-job model override. Becomes this turn's primary, keeping canonical `runtime.fallbacks` (or legacy backups). See [Per-trigger model & effort](#per-trigger-model--effort). |
| `jobs[].effort` | string | no | route-resolved default | Per-job reasoning effort (`none`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`/`ultra`), subject to model support. With a model-only override, the primary keeps `runtime.effort`, a configured fallback uses its own effort or provider default, and another advertised model inherits `runtime.effort` only when it admits that grade. Reasoning-capable models map `ultra` to LOW; models without reasoning use OFF. `max` degrades to `xhigh` unless the resolved model advertises it. `mono-agent doctor` warns and names the nearest supported level when the configured value is outside the model's advertised set. Ranking above `max` only prevents keyword downgrade. |

These limits are checked after inline and folder jobs are merged. Values are measured as UTF-8 bytes and rejected rather than truncated, so an oversized operator-visible configuration fails closed before any jobs arm.

## Per-trigger model & effort

A job can run on a different model or reasoning effort than the agent's default — useful for a nightly deep-research job that should run on a more powerful (and pricier) model than the interactive default. Set `model` and/or `effort` on the job:

```json
{ "id": "deep-research", "expression": "0 3 * * *", "prompt": "…", "model": "anthropic:claude-opus-4-8", "effort": "high" }
```

The override becomes that turn's **primary** model; configured canonical/legacy fallbacks remain. With no explicit job effort, selecting the configured primary keeps `runtime.effort`, selecting a configured fallback uses that route's pinned effort or provider default, and selecting another advertised model inherits `runtime.effort` only when its ladder admits the grade. Unknown cloud metadata stays permissive. Static violations fail `mono-agent validate`; dynamic invalid values are warned and ignored, so the job stays on its safe default. Only the overridden turn is affected.

A pinned model uses a warm session in the job's conversation when continuous sessions are enabled and `runtime.session.isolateProactive` is false. Repeated ticks on that model can resume the durable transcript when `runtime.session.root` is configured; changing the model retires the old epoch and cold-seeds a new one from canonical history. With `isolateProactive: true`, cron ticks remain isolated. Overrides to configured local providers are supported: mono-agent recomputes the target provider's endpoint and capabilities. An unconfigured or invalid local target clears the inherited endpoint block and is rejected rather than accidentally using the host provider. An `effort`-only override keeps the same model chain and therefore must still be compatible with every retained fallback.

## Environment variables

| Variable | Maps to | Notes |
| --- | --- | --- |
| `MONO_AGENT_CRON_ENABLED` | `cron.enabled` | Enables the legacy single-job form; default `false`. |
| `MONO_AGENT_CRON_OPERATOR_ACTIONS_ENABLED` | `cron.operatorActions.enabled` | Opts into explicitly confirmed runtime controls; default `false`. |
| `MONO_AGENT_CRON_DIR` | `cron.dir` | Folder of per-job `*.md` files; default `cron/`. |
| `MONO_AGENT_CRON_JOBS_JSON` | `cron.jobs[]` | Full JSON array of jobs. |
| `MONO_AGENT_CRON_EXPRESSION` | `cron.expression` | Single-job five-field expression. |
| `MONO_AGENT_CRON_TIMEZONE` | `cron.timezone` | Single-job timezone; default `UTC`. |
| `MONO_AGENT_CRON_PROMPT` | `cron.prompt` | Single-job prompt. |
| `MONO_AGENT_CRON_CONVERSATION_ID` | `cron.conversationId` | Optional stable history/session key. |
| `MONO_AGENT_CRON_NOTIFY` | `cron.notify` | Enables native delivery for the single job. |
| `MONO_AGENT_CRON_NOTIFY_CONVERSATION_ID` | `cron.notifyConversationId` | Explicit single-job delivery destination. |
| `MONO_AGENT_CRON_NOTIFY_FAILURE_COOLDOWN_HOURS` | `cron.notifyFailureCooldownHours` | Single-job cooldown, in hours, for model-exhaustion failure notices; default `6`. |
| `MONO_AGENT_CRON_MODEL` | `cron.model` | Optional single-job model override. |
| `MONO_AGENT_CRON_EFFORT` | `cron.effort` | Optional single-job reasoning-effort override. |

The single-job environment form always uses the job id `default`; there is no
`MONO_AGENT_CRON_ID`. Use `cron.jobs[]`, `MONO_AGENT_CRON_JOBS_JSON`, or a
Markdown job filename/frontmatter `id` when the id must be chosen explicitly.
See [Environment variables](/config/env-vars/) for the full precedence rules.

## Markdown job files

Instead of (or alongside) inline `jobs`, drop one Markdown file per job in `cron.dir` (default `cron/`). Frontmatter holds the metadata; the body is the prompt:

```markdown
---
id: morning-digest
enabled: true
expression: "0 7 * * *"
timezone: "Europe/Rome"
conversationId: cron-digest
notify: true
notifyConversationId: telegram:42
notifyFailureCooldownHours: 6
---
Summarize yesterday's unread items. Your final answer is delivered verbatim; call FinishSilently({}) alone if there is nothing new; otherwise fall back to NOTHING_TO_REPORT if the tool is unavailable.
```

:::caution
Folder jobs and inline `jobs[]` are **merged** into one job set. A job id that appears in both — or twice in the folder — is a configuration error, not a silent override.
:::

This mirrors how the webhook channel authors per-endpoint prompts; see [Webhook](/channels/webhook/).

## Configured overlap: ticks are skipped, never queued

The `@mono-agent/app` cron driver pins the scheduler to `overlap: "skip"`. If a tick fires while the previous run of the **same configured job** is still in flight, the new tick is **skipped** — it is not queued and does not run later. The in-flight run continues uninterrupted. Scheduler overlap state is tracked per job, so one job's active run does not itself make a different job's tick overlap. After scheduler admission, however, shared app harness admission and execution limits can serialize work across different jobs or reject a run when shared capacity is exhausted.

The config schema intentionally has no `overlap`, `maxQueueDepth`, or `overflow` key. Direct embedders of `@mono-agent/trigger-cron` can select queue or replace behavior through the programmatic `startCronAdapter` API; those adapter options are outside this config-focused channel surface.

:::note
Pick an `expression` whose interval comfortably exceeds the job's typical runtime. The web channel records an overlapping firing as `skipped_overlap`; it never pretends that the firing ran.
:::

## Preflight gates: skip work, not ticks

A job may declare a deterministic `preflight` argv that is evaluated before the model responder. The gate answers whether this firing has work:

```json
{"run": false, "reason": "no new items"}
{"run": true, "input": "3 new PRs: #951 #952 #953", "reason": "optional"}
```

- `{"run": false}` ends the firing as `skipped_gate`: no model turn, no conversation turn, no notification, and no failure-notice cooldown movement. The job slot is released immediately, so the next tick fires normally.
- `{"run": true}` runs the job as usual. When `input` is present it is appended to the job prompt inside one `<preflight-input>` block, and the request metadata records `cron.preflight = { outcome, inputBytes }`. The block is operator-owned data — nothing in the runtime interprets it — so a prompt that depends on it should say what to do when the block is absent.
- Unknown keys are ignored; `run` must be a boolean, and `input`/`reason` must be strings when present.

The gate is an explicit argv and is never split from a shell string. Folder jobs declare it as one single-line JSON array in frontmatter (`preflight: ["node", "scripts/check-queue.mjs"]`); inline jobs use `cron.jobs[].preflight`, and the single-job environment form is `MONO_AGENT_CRON_PREFLIGHT_JSON`. `preflightTimeoutMs` (or `MONO_AGENT_CRON_PREFLIGHT_TIMEOUT_MS`) bounds one evaluation: a positive integer in milliseconds, default `5000`, capped at `60000`. Malformed declarations are startup config errors, so a typo can never silently disable a gate.

The gate runs in the agent root with the inherited environment plus `MONO_AGENT_CRON_JOB_ID`, `MONO_AGENT_CRON_RUN_ID`, `MONO_AGENT_CRON_SCHEDULED_AT`, and `MONO_AGENT_CRON_TRIGGER`, so it can dedupe or read external state. It must be side-effect-free with respect to the job: it reports what it sees, and never advances the job's own state.

**Fail-open is absolute.** A non-zero exit, a signal, a missing executable, a timeout, stdout over its cap, or a malformed verdict runs the job with its plain prompt and records a stable error code (`exit_nonzero`, `signal`, `spawn_failed`, `timeout`, `invalid_json`, `invalid_verdict`, `output_overflow`; `callback_timeout` when the adapter's own race timer wins) — never a silent stop. Stderr is diagnostic only: it is kept truncated to its cap and never changes the verdict. The durable record carries codes and a bounded reason only: raw gate stdout, stderr, argv, and environment values are never persisted, and a failed gate's stderr may appear once in the log, truncated to 1 KiB at `warn`.

The gate holds the job's overlap slot while it evaluates, so a tick that lands during the gate is an ordinary `skipped_overlap` blocked by the gating firing. The run watchdog (`maxRunMs`) starts only when the responder starts, so a slow gate never consumes the run budget. A `run: false` verdict cannot suppress a manual **Run now**: the gate still runs, its `input` is still used, and the firing is recorded as `overridden`. Stopping the app or replacing the firing during the gate cancels the firing without inventing a start time.

Every attempted gate is recorded per firing — verdicts, timeouts, cancellations, and manual overrides alike — in the owner-private control store. The console shows a gate skip as `skipped_gate` with the gate's bounded reason, never as a failure.

## Web console and operator APIs

The web console has a dedicated **Automations** navigation destination populated from the agent-scoped overview, independently of the loaded Chats page. It lists configured jobs before their first run and shows each overview job once with its id, human-language cadence/timezone, enabled state, last or active run, and agent-authored next run. The list sorts by most recent invocation, newest first (completion, then start, then admission stamp, with a deterministic job-id fallback); jobs that never ran trail the invoked ones. Selecting a row opens the existing stable `/agents/<sourceId>/cron/<jobId>` read-only history route, and opening that route directly selects Automations navigation. Loading, unsupported, unavailable, saved-snapshot, empty, and truncated states remain distinct. A saved overview and cached history remain readable while the agent is offline or lacks current cron capability, but stale schedule state is labelled, not actionable, and never presented as a live next-run prediction. Chats requests use a server-side scope that excludes cron channels before search, limits, and cursors are applied; webhook conversations remain Chats, and unscoped API callers retain the backward-compatible mixed listing.

The web cron header shows schedule, timezone, effective state, last and next run, and health from the agent-authored overview. **Run now** and **Enable/Disable** use the existing confirmation, authentication, idempotency, and capability gates. They remain visible but disabled with the authoritative reason when the live agent does not allow actions. **View config** opens the existing redacted, read-only configuration view whenever live cron reads are available. The console never reads `source.configPath` or computes a next run, and never treats stale snapshot data as actionable; agents without current cron capability remain readable through cached history.

The running agent remains authoritative for configured/effective state, last and next run, health, run records, the redacted configuration view, and all action outcomes.

Run records use a durable per-job admission sequence. Scheduled ids are `cron:<encodedJobId>:<scheduledAt>`; manual ids use the disjoint `cron:<encodedJobId>:<observedAt>:m<sequence>` form. The feed orders every admitted, running, queued, succeeded, failed, cancelled, skipped, or dropped record by immutable `(orderedAt, sequence, runId)`. The artifact run id is a separate link when one exists.

A visible terminal run also offers **Reply**. It creates a separate normal
conversation for the same agent and leaves its composer empty and focused; it
does not continue the cron session, rerun the job, invoke a provider, or send a
message automatically. The imported context is an immutable, explicitly
untrusted snapshot of the exact persisted source/job/run: summary by default,
or detail only when that detail was already loaded before activation. The
snapshot is capped at 32 KiB with explicit source and consumer truncation and
excludes activity/tool payloads, files, artifacts, prompts/config, and adjacent
history. Reply is unavailable without a live agent positively advertising
context-import v1 and its full byte bound. If the request outcome is unknown,
the console requires an explicit retry of the same operation and never replays
it during startup. The current page retains that unresolved identity even when
session storage is unavailable, and a temporary offline/unsupported preflight
on its retry does not replace it with a new operation. Status, time, and Reply
stay visible while secondary run diagnostics remain available under **Details**.

Operator control APIs require `cron.operatorActions.enabled`, registry health, idempotency, and explicit confirmation returned by the agent. Run-now reuses the scheduler's fixed skip-overlap guard and watchdog. Consequently, a scheduled tick arriving while a manual run is active is recorded as `skipped_overlap`, attributed to that manual run, and does not make the job unhealthy. Enable/disable is a durable **runtime override**; it does not rewrite any of the layered config, environment, or Markdown sources.

The agent stores overrides, run ordering, idempotency receipts, and audit records in owner-private `.mono-agent/cron-control-v1/`. An absent directory is normal first-run state and is created before jobs arm. A present but corrupt, insecure, or already-leased store is fail-closed: no cron jobs arm, lifecycle/discovery reports the cron channel as degraded, an error is logged, and `mono-agent doctor` reports the state for recovery. Removing this directory is not a routine enable/reset operation because it discards runtime overrides, ordering, idempotency, audit, and bounded run history.

## Run watchdog: a wedged run is aborted, not left to starve

Skip-on-overlap protects against a *still-running* prior tick. A separate watchdog protects against a *wedged* one. If a run never settles (a hung destination resolver, responder, or provider call), it would otherwise hold the job's slot forever and skip **every** future firing as "a prior run is still active." To prevent that, the cron channel runs each job under a **20-minute watchdog** (`maxRunMs`, default `1200000`): a run that does not finish in time is aborted and its slot reclaimed, so the next tick can fire.

The watchdog and the scheduler slot it reclaims are **per job**: a wedged run does not occupy a sibling job's cron overlap/watchdog slot. That isolation stops at scheduler admission; shared app harness admission and execution limits may still delay sibling provider work or reject it when shared capacity is exhausted. Set `jobs[].maxRunMs` (or `maxRunMs` frontmatter) to override the default for a specific job. Programmatic callers can still set `maxRunMs` on `startCronAdapter` as the adapter-level fallback. An aborted run is recorded with an `interrupted` status — see [Run artifacts & traces](/observability/artifacts-and-traces/).

Programmatic destination resolvers receive the run's `AbortSignal`, and their promise is raced against it independently of the watchdog. Consequently, overlap replacement or adapter stop reclaims a firing that is still resolving even when `maxRunMs` is unset and the resolver ignores the signal; later settlement is discarded.

## Sharing memory and history with `conversationId`

Each tick defaults to its own ephemeral context. Set a stable `conversationId` to make every tick of a job land in the same run-history thread, so the job accumulates history and shares memory across runs — useful for digests that should not repeat themselves or jobs that build on prior state. This is not the notification destination; use `notifyConversationId` for that. Two jobs that set the same `conversationId` will share that thread.

See [Sessions & concurrency](/runtime/sessions-concurrency/) for how conversations map to provider sessions.

## Related

- [Cron digest + proactive notify](/playbooks/cron-digest-proactive-notify/) — end-to-end scheduled-digest playbook.
- [Delivery & send tools](/channels/delivery-and-send-tools/) — push a tick's output to a channel.
- [Channels overview](/channels/).
