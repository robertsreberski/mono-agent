# Validation

Before config exists, `mono-agent preflight [--json] [--port <n>]` checks the
host without loading config, `.env`, credentials, or providers. Its versioned
host report checks real native loads and optional local capabilities; exit 0
means no errors, not every optional capability available. Follow its explicit
remediation commands manually. `doctor` remains an alias of config-aware
`validate`, not of `preflight`.


Use validation that matches the chosen composition path. Do not claim the host works from a typecheck alone.

## Config Validation (default path)

In the user's agent folder:

```bash
mono-agent validate
```

The report covers core config, runtime support for the primary and every
fallback model, identity/skills/memory/MCP paths, the sandbox policy,
observability (artifacts, traceability, and configured exporters), runs health,
managed launchd logs, secret placement, and every channel (`ok` / `waiting` /
`disabled` / `error`). Its Runtime provenance section identifies the CLI
producing the report by a full managed closure id only after validating its
private marker, freshly recomputed installed closure, and coherent current
closure manifest, or reports `dev (unmanaged)`; under `--consumer`, that is
still the validator CLI rather than a separately running daemon. The launchd-log
section reports active, retained, and total bytes for safely inspected streams,
marks unsafe or unreadable byte inventory unavailable, and never rotates or
changes permissions. Exit 0 means the folder is structurally valid; fix every
`[error]`, and treat `[waiting]` as an unresolved selected dependency rather
than a readiness claim.

All read/status commands accept `--json` for scriptable checks (`validate`, `config`, `presets`, `status`, `sandbox status`, `install-skill --project --check`, `runs report`, `runs audit`, `memory`, `continuations`): each writes exactly one stdout JSON object with a top-level `ok: boolean` — exit `0` when ok, `1` when it ran but failed, `2` for a usage error.

From a separate orchestration folder, validate a downstream consumer without changing cwd:

```bash
mono-agent validate --consumer <agent-folder>
```

The consumer folder's `.env` loads by default, relative `--config` and `--env-file` paths resolve inside that folder, and missing memory roots warn read-only instead of being created.

Then start and confirm the status lines:

```bash
mono-agent start
```

Every channel the user asked for must report `running` with its endpoint facts; anything `failed` is a blocker, not a footnote.

On macOS, managed start also installs a no-`KeepAlive` recovery helper that runs
at login and every five minutes. It safely reconciles an inactive worker, a
changed keyed snapshot, or a different available controller CLI closure without
executing mutable source bytes. The existing worker stays live during runtime
installation; failed recovery preserves the helper and both definitions for the
next scheduled retry. `mono-agent stop` removes that authority, so an explicitly
stopped agent is not resurrected.

Confirm the authoritative process boundary with:

```bash
mono-agent status --json
```

Treat `ok: true` as proof only because the status command now requires the trace
PID to be alive and equal launchd's current PID. When launchd has no matching
live process, cached `running` channels are rendered `stopped`, live endpoint
facts are omitted, `pid` is `null`, and the command exits 1. Do not interpret an
old trace manifest by itself as a running consumer.

## Documentation Validation

To confirm a skills folder is indexable (replace `<skillsRoot>` with the
agent's configured skills root, e.g. `./skills`):

```bash
node --input-type=module - <<'EOF'
import { loadSkillIndexFromDirectory } from '@mono-agent/conversation';

const skills = await loadSkillIndexFromDirectory('<skillsRoot>');
console.log(JSON.stringify(skills, null, 2));
EOF
```

Expected:

- Every selected skill appears in the index.
- The description is the first plain paragraph from its `SKILL.md`.
- The `mainFile` points at `<skillsRoot>/<skill-name>/SKILL.md`.

## Repo Validation

Run the narrow checks for doc-only changes:

```bash
pnpm run check:architecture
pnpm run typecheck
git diff --check
```

If code or config behavior changes, add the relevant package tests:

```bash
pnpm --filter @mono-agent/<package> run test
pnpm --filter @mono-agent/<package> run build
pnpm --filter @mono-agent/<package> run typecheck
```

For broad host or repository changes, run the full workspace gate:

```bash
pnpm run build
pnpm test
```

## Smoke Tests By Surface

| Surface | Smoke |
| --- | --- |
| Web console | Start the host, connect through `mono-agent web run --loopback`, and complete one real prompt against the running responder. |
| Telegram | Send one allowed chat message that uses a tool; verify the final reply arrives as a new message and the transient activity ledger is deleted. When generated reply files are required, include `![Report](tmp/report.csv)` in a finished answer and verify one native document arrives at the exact reply target. |
| Slack | Send one allowed DM or channel message that uses a tool; verify formatting, a fresh final reply, and deletion of the transient activity ledger. When generated reply files are required, include `![Report](tmp/report.csv)` in a finished answer and verify the external upload completes in the exact channel/thread. Open `@agent /model`, choose a configured option, and verify DM-wide or shared-channel-thread-local scope as appropriate. |
| Web rich replies | In the web console, open an inline image, download one generated reply file and verify its name, size, and content. For an MCP App on an all-Pi route chain, verify the App appears connected, a tool call shows the bounded/redacted confirmation preview, keyboard focus stays in the modal, and a denied action leaves the App isolated. |
| Adapter send tools | When `SlackSendMessage` / `TelegramSendMessage` are available (allow-all, or an explicit `tools.allowedTools` entry) with the channel enabled, call them from a non-Slack/Telegram surface such as web, cron, or OpenAI API to an allowed destination; verify delivery, then reply at the destination and verify the exact sent text appears in replayed history. |
| WhatsApp | Send one allowed sender/group trigger and verify the reply. |
| OpenAI API | `curl /v1/models` and `/v1/chat/completions`. |
| A2A | Send text to the Agent Card URL with `sendA2AMessage()`. |
| Webhook | `curl` the invocation path and inspect the response body/status. |
| Cron | Run a one-off scheduled invocation or wait for one tick. |
| Observability | Confirm a run writes a JSONL artifact with strings capped: non-numeric values under sensitive-looking object keys are redacted; numeric values under matched keys are retained; retained free text is scanned for a closed set of high-confidence credential shapes. |
| Memory recall tool | With any memory backend configured (`memory.recallTool.enabled` defaults on), ask the agent for one targeted old fact and confirm `MemoryRecall` appears and returns it. Active-conversation-relative questions must remain in chat context, not durable search. |
| Memory journal tool | With a synthetic local Lite/Journal/BuJo store and policy allowing `MemoryJournal`, call an explicit date range and IANA zone over at least two pages. Verify instant/id order, stable cursor continuation, safe relative provenance, lifecycle state, audit/dropped exclusion, explicit completeness metadata, and no embedding/chat request. A complete empty range must be `noData`; backend failure must be `journal_unavailable`; disabled reads and unsupported custom stores must advertise no endpoint. Prompt/description assertions prove routing contracts, not autonomous model choice. |
| Retained conversation evidence | Use a throwaway root: owned producer → restart → actual History request tool → reset/purge. Verify digest-bound ≤8 KiB UTF-8 retrieval, rollover, finalized-only current-run visibility, scope/cursor tampering, redaction/truncation/tombstones, nested-result omission and incomplete coverage. Default `"*"` allows the tool; an explicit deny omits the whole tool; continuity false removes said only; tools/runs exclude current-run records. This proves retrieval, not semantic improvement. |
| Read another web chat | In a throwaway console, enable `tools.conversationRead.enabled`, search/list for a same-agent ordinary chat, and follow its id and any readable search anchor into `ReadConversation`. Verify bounded pages, archived and wake prose, no raw tools or attachment bodies, unchanged read state, and denials for other agents, channel/wake callers and revoked capabilities. |
| Session tool history | Complete a managed tool call, start a later cold turn in the same logical conversation, and confirm its bounded path-opaque call/result projection is available. Force one accepted write past the 250 ms foreground ceiling in a throwaway store: its event must say `deferred` without the “not saved” warning, and run finalization must wait until `History` can retrieve the committed row. After compaction, use `History {scope:"tools",action:"search"}` then scoped `get`; verify another conversation and the current run remain unavailable. A definitive writer rejection must still say `failed`; a crash-dangling call must recover once as `interrupted` without rerun, while a clean writer shutdown must not be reported as crash recovery. |
| Detached persistent child recovery | With ProcessJobs and persistent Agent/AgentManage enabled on an exact-conversation Pi route, create a retained recovery receipt and inspect it before acknowledgement. Verify one acknowledged continuation runs once, a repeated request is rejected without another provider call, and a failed acknowledged `close:true` continuation preserves its pending AskParent question. Make the private registry unreadable in a disposable fixture and require a path-free unavailable result with the acknowledgement still usable after restoration. `mono-agent doctor` may report only bounded retained, unresolved and owner-unavailable counts, never identifiers or private paths. |
| Interactive web browser | In Chrome settings check the extension and the selected agent separately. Confirm the visible Chrome or Isolated choice before Send. A skill reference or successful agent check does not authorize an action. |
| Web research | Run `mono-agent validate` and require the Web search & fetch section to prove the explicitly selected Ollama or configured loopback SearXNG route plus `agent-browser >=0.33.1` when rendering is enabled. Then ask for two query variants and one official-page fetch; require canonical ranked URLs, untrusted-content boundaries, honest provider/render failures, and bounded timing metadata without query/URL/credential leakage. Rendering never proves access-challenge bypass. |
| Semantic memory search | With `memory.embeddings` set, first prove the configured provider only: Ollama model advertises `embedding` through `/api/show` and answers `/api/embed`, or LM Studio model has exact `type: "embedding"` in `/api/v1/models` and answers `/v1/embeddings`. Verify the finite vector dimension matches config, then ask a paraphrased question about an old note and confirm `MemoryRecall` returns it. Never accept a cross-provider fallback as proof. |

## Failure Handling

Report failures as explicit blockers or follow-up work. Do not present:

- a missing runtime as a successful fallback
- disabled tools as a successful MCP integration
- a fake adapter request as a product-runtime smoke
- a redacted or skipped secret as proof that the live adapter works
