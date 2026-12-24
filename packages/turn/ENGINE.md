# Engine contracts

Runtime-owned execution and storage, exposed through the three
`@mono-agent/turn/engine` entrypoints (root, `/sessions.js`, `/owned-fs.js`).

## Responsibility

Own the model-run loop, journal schema and storage, legacy v3/v4 import, retry
stream and attributed compaction kit. Pi AI supplies models/providers and Pi
Agent Core supplies `runAgentLoop`; the engine does not fork those dependencies.
The `sessions.js` contract owns storage outcomes, not runtime result objects,
warnings or run-option policy. Process-wide provider fan-out stays in runtime.

## Retained cold-summary admission

`retained_summary_admitted` is a closed, version-1 metadata payload inside the
schema-2 journal. It binds source publication/retained bytes, renderer UTF-8 entry
and pack hashes, destination canonical epoch/owner/physical bucket/handle/journal,
and the actual persisted seed-entry ID/message digest.
`reseed_predecessor_admitted` is a separate closed version-1 payload with the same
binding, destination and seed, but **no selection**: it authenticates a committed
retained predecessor without claiming it was quoted. Exactly one receipt across
both kinds is allowed;
it must follow synthetic seed appends and host beginTurn/owner binding, precede
operations, and sync before compaction or provider dispatch. IDs allow up to
4,096 UTF-8 bytes within the overall 8-KiB metadata bound. Invalid/unavailable
candidates before the write emit `retained_summary_admission_skipped` and keep
legacy execution; write/fsync failures remain storage failures. No text copy or pin
is stored. Orphan seeds and interrupted host-turn starts confer no protection.

Late `eligibleForReseed()` runs under the canonical owner only after real fresh
or create-on-miss resolution, with no inherited projection. It is independent of
pack suppliers. Prepared dispatch installs this capability after its actual
destination epoch/descriptor is ready. A true warm resume never admits again;
without a real persisted synthetic seed anchor, admission is skipped.

Host selection travels with that call's exact messages, not mutable supplier
state. The host-only resolver is protected from request/private-route overrides
and stripped from detached attempts. It derives the destination epoch only from
canonical owned state; absence keeps legacy behavior with no receipt. Publication
trust comes from the continuity participant's native evidence, not from storage
matching labels. Reopen validates before repair/dispatch, including seed hashes
and, when active, the exact bound retained source. Missing optional access/owner,
disabled continuity, purge/revocation or an excluding continuation boundary emits
`retained_summary_legacy_fallback` and runs legacy context without a protected cold
predecessor. Diagnostic failure cannot block this fallback. Only structural receipt
integrity failures against the actual owner/epoch/bucket/handle/journal/seed remain
unavailable for reconstruction. A covering native checkpoint ends source resolution
before any access check; coverage propagates on its active branch. Rewind reactivates
resolution with the same legacy fallback for an absent source. Retained-only cuts
guard context ancestry (tip), allowing queued steering metadata during generation;
composed inherited-prefix cuts retain their existing sequence guard.

The authenticated predecessor enters ordinary and split preparation before
summary-input/budget planning. Native checkpoint predecessors take precedence over
cold sources, including repaired projections. Existing refusal identities, paid
ceilings, manual/reactive and inherited-prefix bypasses and capacity bounds stay
unchanged. Before any summary call, retained-only input is checked through the
actual ordinary/split request builders and provider headroom policy, including
focus, evidence, conversation/pack, whole predecessor, protected frame and
output/thinking reserves. Split reused-history output envelopes are checked too.
If it cannot fit, preparation/targets/requests are rebuilt without the retained
predecessor or its generated frame; a content-free
`retained_summary_legacy_fallback` warning reports `destination_headroom`. That
cut records no retained coverage. Legacy input can still fail its existing fit
checks; if no cut commits, the receipt remains active for reconsideration.
Native/inherited predecessor rules do not change.
No-admission journal bytes/projections remain unchanged. Legacy journals
are forward-readable; old readers reject the new closed kind. Binary downgrade
against carrier-bearing journals requires a separately approved reconstruction/reset.

## Install / Usage

```bash
pnpm add @mono-agent/turn
```

Node.js 24.15.0 or newer is required. Hosts normally use the provider glue in
`@mono-agent/turn`, rather than driving this low-level entrypoint directly.

For execution reconciliation, `expectedInputs` must contain exactly one
`initial` entry for the descriptor's original input, even when it was never
consumed. Include **every native live admission** for this turn: queued,
cancelled (including end-of-turn cancellation), and consumed. Omitting a
cancelled/unconsumed native admission is an `admitted_inputs` mismatch. A host
may also list durably fenced offers not yet admitted by native storage; those
extra expectations do not prove native consumption, dispatch or completion.
Digests cover the exact serialized native content: original prompt content and,
for live input, `formatLiveInputGuidance(body, prompts)` content, not the raw
follow-up body. Expected placement for the original input remains `initial`
even when its first durable consumption is in a native `replay` operation;
matching still requires the bound original ID and exact content digest. Live
inputs must match `live` placement exactly. Steering requires a fully admitted,
active logical turn; offers before/between turns or during `beginTurn` reject,
and polling selects only offers admitted to the current turn. `endTurn` durably cancels remaining
unconsumed native offers before sealing; none carries into the next turn.

## Architecture

### Data flow

1. A host opens a session with a stable, model-independent journal ID.
2. The driver records logical turns and their distinct execution operations.
3. Pi's agent loop dispatches models and tools through host-supplied hooks.
4. The journal retains native message envelopes; context is projected separately.
5. Compaction uses the attributed cut/estimator while the host owns policy.

### Package structure

| Source | Responsibility |
| --- | --- |
| `src/engine/journal-types.js`, `src/engine/journal-schema.js` | Versioned wire contract and incremental reference validation |
| `src/engine/session-store.js` | Memory and durable journal repositories |
| `src/engine/journal-reader.js`, `src/engine/journal-lock.js` | Offset-backed incremental validation and SQLite kernel locks |
| `src/engine/session-lifecycle.js`, `src/engine/native-journal-storage.js`, `src/engine/session-registry.js` | Storage lifecycle, managed evidence and registry factories |
| `src/engine/legacy-import.js` | Idle effective-main legacy v3/v4 import |
| `src/engine/run-driver.js`, `src/engine/retry-stream.js` | Model operations over Pi's loop |
| `src/engine/session-context.js` | Adapter-shaped native context projection |
| `src/engine/compaction-kit/` | Attributed summary/cut/estimator helpers |

Owned, non-group/other-writable legacy roots (including 0755) are tightened to
0700 through a pinned no-follow descriptor. Session directories/files remain strictly
owner-private; writable or foreign-owned roots are rejected. One permanent catalogue mutex
serializes acquisition and retired-writer lock reclamation; per-journal writer
locks never hold that mutex over model execution. Non-waiting writer acquisitions
retry catalogue contention for up to 250 ms with abortable 10 ms polls, but still
refuse an occupied journal writer immediately. Catalogue-only non-waiting probes
remain immediate. Exhausted contention carries `ERR_HARNESS_WRITER_BUSY` and is
retryable; runtime turns report `native_journal_busy`, not a provider failure or
a session miss that could trigger cold replay. Torn owned tails are repaired
and fsynced before reuse; complete corruption and resource failures are explicit.
Native records above 2 MiB and journals above 32 MiB are supported.

Idle legacy v3/v4 imports retain a source inode/content fingerprint and import
ID in owned staging. Complete context is sealed and fsynced before publication;
publication directories are synced before the source is identity-checked and
archived. Process-crash retries resume validated stages or rebuild incomplete
unpublished context from that unchanged source. Published context is never
removed merely because archival or a later sync failed. A synced archival
completion turn makes later opens independent of the optional archive; retirement
removes matching archived evidence as well as publication/staging. Duplicate IDs, replaced
sources and corrupt complete records fail closed. Headers publish atomically
through synced `.creating` files. Incomplete unpublished creations do not poison
the catalogue; source-bound imports rebuild them under ownership. Abandoned
native UUID `.creating` headers (including empty headers) are reclaimed with
their writer-lock files under the catalogue, only after nonblocking writer
acquisition and identity validation; context-bearing/unknown artifacts pin state.
Open legacy operations instead create a clean break without replay or source
mutation. No unreleased mono-v1 converter or mixed-binary writer mode exists.

The driver fsyncs logical turn/input admission before provider dispatch,
assistant/call evidence before tools, started admission before host invocation,
and observed outcomes before tool execution resolves (including parallel batches).
Existing published journals keep each file-fsync barrier; directory fsync is
reserved for create/rename/unlink and incomplete-publication recovery. Immutable
parsed envelopes have an 8 MiB/512-record LRU cache (large records still stream).
Read batches serialize with appends and validate pinned path/fd/version before
and after cache use. A single bounded closed-store index can be reused only for
an exact unchanged inode/size/mtime/ctime and matching header identity; otherwise
reopen fully scans and validates. Rewind, retirement and identity/version changes
invalidate the appropriate caches. The writer lock is still released at close.
A poisoned journal aborts admission and is terminal, never provider failover.
Pre-write schema rejection fails the attempt without poisoning the healthy writer;
I/O, fsync and post-write identity/application faults remain terminal.

Reopen appends an idempotent interruption account and interrupted scope ends,
without running any provider or tool. Prompt-only missing-result evidence
separates crashed outcome-unknown (check whether it took effect), user-interrupted,
skipped and superseded work. Returned outcomes survive before native envelope
placement; synthetic projection never becomes a successful recovery receipt.
Provider suspension stays distinct: reopen accounts for it as suspended, not resumed, without invoking its deferred continuation.
Non-durable streamed drafts may have been lost. Current instructions/tools are
rebuilt by the host, not historical prose.

Compaction persists the exact summary envelope, ordered preserved message IDs,
explicit derived messages, count/model/coverage/version metadata and syncs before
completion/use. Process reopen replays that checkpoint with no summary call or
new summary timestamp. Compaction flattens entries into repaired messages only
when an interruption account is eligible in the active slice, using the same
selector as prompt context. Stale or unknown accounts keep native checkpoints
and ordinary native failed-draft handling (including `includeFailed:true` for
mid-run estimates); live accounts retain the existing flattened projection.
Eligibility includes a null anchor when the slice starts at index zero, even
when that entry itself is a checkpoint.

Protected host descriptors can explicitly opt in with `reconciliation: { version:
1, purpose: "execution" | "compaction", fenceDigest, initialInputId }`. Execution
requires a host-owned input ID; compaction requires null and cannot start a prompt
operation. The first durable start carries the owner/bucket/handle/revision/model
binding; later binding records remain. Opted-in ends carry a versioned minimal
runtime-result seal, or an unavailable-result interruption account, never success
inferred from an earlier operation. The `sessions.js` entrypoint exposes
`reconcileNativeSessionTurn`, which uses the internal `readTurnEvidence` and
`matchTurnEvidence` helpers to check ordered references, ownership, purpose,
model, fence, baseline and exact consumed input digests before storage repair. Repositories
support `open(metadata, { repair: false })` for matched-owner inspection without
accounting or torn-tail truncation; after a match, `prepareReconciliation()`
syncs the validated prefix and permits storage-only repair. Mismatches close
without mutating native bytes, including a torn tail. Input digests
are SHA-256 of JSON-serialized native content (plain strings normalize to a
single text part); only original/live host inputs are consumed, not internal
finalization prompts. Import and ordinary reopen share final-operation and
suspension account selection, excluding administrative completion scopes.
Operation evidence is ordered by start sequence; the final operation is the
one with the greatest end sequence. A nested compaction starts after its parent
prompt and closes before it, so it never replaces that prompt's final result.
Unsealed-turn recovery with no open operations accounts the last closed
operation using the same journal identity.
The host owns canonical history, dirty-turn adoption and model-switch policy.
Configured Web switching publishes a structured handoff before admitting the
incoming turn and retires only the outgoing journal after canonical publication.

### Opt-in evidence projection and handoffs

`createManagedNativeJournalStorage` from `sessions.js` returns the managed-storage
capability object. Its `captureEvidence` method uses the internal
`createEvidenceView` helper to validate at most one host-supplied current-journal
descriptor (header, frozen record digest/tip, ownership binding), explicit
canonical-only gaps and the prior accepted handoff. Composed compaction coverage
must equal the prior handoff's coverage exactly. It does not authorize ancestry:
the host must obtain the descriptor from its canonical state. Missing evidence is
an error or an explicit canonical-only gap, never an empty successful native
resume.
`projectContext` retains its original array contract unchanged and accepts only
native journal entries. A validated view feeds handoffs only: native envelopes
are never projected across a model change, including a return to an earlier model.

The internal `scanEvidenceSegment` helper streams a frozen journal twice with
the secure reader:
every record is validated and digested, but only the effective tail (from the
last compaction checkpoint's kept messages, or the whole epoch, which starts
after the prior handoff) and the records cited by unresolved work are retained.
The capability object's `prepareHandoff` method selects up to three whole recent
logical turns of that tail
and a mechanical ledger of genuinely unresolved work: outcome-unknown or
unplaced calls from the whole epoch (including started rewound effects; never
dropped), turns and calls interrupted since the last completed model turn, and
unconsumed inputs. Failures the model already saw before a later completed turn
are history, not ledger entries. The capability object's `buildHandoff` method
accepts a strict
structured summary, or the prior handoff's previously validated structured
summary plus the complete suffix after the last checkpoint. A suffix without a validated prior
summary is text-only replay and returns `summary_required`; a compaction
checkpoint alone is not a handoff. Historical tool calls are labelled data, never executable
calls or recovery receipts. Visible text is preserved; opaque reasoning is
referenced rather than invented. The latest turn and ledger are mandatory.
Recent selection is frozen before summary production; an oversized artifact
never drops authoritative recent turns after receiving prose. The checkpoint route keeps only the latest group as recent, with the complete
ledger and suffix. Malformed
summaries and unfit mandatory history fail explicitly; there is no
chunked summarization or clipping. Returned artifacts are proposals: the host
publishes the sole immutable content authority and caches its exact bytes/hash.

The capability object's `createBudget` method wraps the internal
`createHandoffBudget` helper, reserving `max(16384, estimated host tokens + 4096)`
for the
frozen host context (including resolved tool declarations), current input,
output and `max(4096, 5% of the target window)` safety. The deterministic estimate
is conservative, not a provider-tokenizer guarantee. Pass the frozen budget as
the run driver's `handoffDispatchBudget` option. The driver uses the internal
`checkHandoffDispatch` helper to validate the complete normalized request before
dispatch; late host/input overruns refuse rather than repair a cached handoff.
These evidence/handoff helpers are private modules, not additional root exports.

`projectInheritedContext` and the opt-in run-driver `inheritedProjection`
compose a host-accepted prefix with the current journal's delta. The prefix is
never seeded or copied into current evidence. Compaction sees the composed view
and records schema-2 `inheritedCoverage`; reopening validates that coverage and does
not replay the prefix twice. The default guarded compaction hook clamps its cut
and split-turn start beyond the entire inherited prefix before any summary call,
even with a small current delta. A non-reducible inherited tail is refused before
billing; the final publication guard also rejects copied inherited envelopes.
The first projected turn durably records a schema-2 `projectionBinding` with artifact
id/hash, coverage and inherited-message digest, not another content copy. Until
a composed checkpoint subsumes it, a runtime reopen cannot omit or change that
projection. Afterward, supplied coverage must match the composed checkpoint,
and later compactions carry that coverage even when the projection is omitted.
The binding's `evidenceDigest` hashes JSON bytes, including object key order:
hosts must preserve the accepted message/coverage key order when rebuilding it;
semantically equivalent reordered objects are not an identical projection.
If the inherited prefix alone exceeds the summarizer's context budget, the
runtime cannot compact it. The configured host must prepare a bounded accepted
projection/new epoch at switch time or refuse/reseed; this is a known limit for
configured switching, not permission to clip a cached handoff. Raw
current-journal evidence inspection is unchanged.

The optional run-driver `toolResultRequestNote(entryId)` returns request-only
text for one of the current journal's tool-result entries. The driver appends it
to a copy of that result in each request projection, so dispatch-budget checks
and threshold estimates include it. Source messages, journal records, events and
compaction input never carry it. Inherited, retained-tail and other non-entry
copies are never noted.

The optional run-driver `handoffDispatchBudget` rechecks normalized instructions,
resolved tool declarations, required history and current input before every
dispatch, pins the output reserve and charges late provider-payload growth. It
refuses overruns without threshold compaction or cached-handoff repair. The host
supplies this frozen budget for switch/incoming execution only; later ordinary
turns can compact normally. `JsonlSessionRepo.open` additionally accepts a
synchronous `validateHeader` assertion, called on the actual validated header
(including warm opens) before repair or accounting. It does not grant host
ancestry or switch authority.

Native filenames are authoritative: misnamed files remain unattributed,
preserved and charged, never treated as another handle's journal.

Every new journal uses `managedJournalId(handleId)`, record schema 2 and
ownership schema 1. Create, existing-journal reopen and freeze use direct native
paths, not catalogue walks. Legacy filenames contain an independent timestamp
and directory, so create-on-miss/import may discover **legacy files only** to
preserve damaged-handle refusal; existing native reopen/freeze never does.
`hostAuthority` presence, not a schema number, distinguishes
a guarded journal. The host owns its immutable version-1 authority reference
(`rootId`, `authorityId`, `ownerKey`, `historyBucket`) and holds drained
conversation ownership across native I/O; `assertOwned` must reject lost ownership.

Guarded journals are created guarded through `createGuardedEpoch({ id,
hostAuthority, assertOwned, timestamp })` or `create({ hostAuthority,
assertOwned, ... })`, without a writer-version gate or in-place header upgrade.
Guarded opens re-establish publication barriers before repair and reject
contradictory host/instance binding. Memory stores retain private validated headers.

Older binaries must stay stopped once the root is upgraded. Rollback requires
restoring consistent host/native backups, never stripping authority metadata.

Guarded native deletion requires matching `hostAuthority`, `assertOwned` and
`disposition: "C" | "D"` options on `delete`, `retire` or `retireByHandle`.
For C, the host assertion proves an eligible unreferenced current/retirement
target; for D, it proves membership in the host's restartable reset/retention
transaction. P uses preserving detach, never deletion; U cannot target guarded
host evidence. These primitives do not discover membership or authorize reset
themselves. Any explicitly supplied deletion disposition is
validated even for an unguarded journal: only C/D may delete, while P/U/unknown
values reject. Unguarded/stateless/subagent callers passing no disposition keep
their existing behavior. Guarded deletion refuses a foreign live writer instead
of waiting under host ownership, validates journal publication/stages, and reasserts the host claim before each unlink. Optional
`onPhase` hooks expose file removal and member directory-sync boundaries for
process-kill verification; hooks are not an alternative durability barrier.
Memory repositories clone caller metadata and retain a
private validated header so metadata mutation cannot forge or demote authority.

Native deletion accepts either authority as the second argument or
`(metadata, cancellationContext, authority)`; cancellation context alone never
supplies authority, and ambiguous mixed arguments reject. The header guard does
not enable host switching, supply canonical history/retention transactions, or
grant replay permission.

## Public API

### Start here

The engine has exactly three entrypoints. All exports are named explicitly;
implementation modules and the former granular subpaths are private.

- Root: `MemorySessionRepo` / `JsonlSessionRepo`, `createRunDriver` and request
  projection, input digests, handoff summary validation/estimation, the eight
  runtime compaction helpers, and the frozen `ENGINE_CONTEXT` singleton.
- `sessions.js`: native ownership, registry factories, lifecycle, recovery,
  reconciliation, managed-storage capabilities and `settleNativeSession`.
  Resolve returns ready/unavailable storage outcomes; commit reports persistence
  failures; capture returns a receipt or not-durable outcome. Runtime façades
  preserve the existing runtime results, warnings and option policy. The native
  registry is registered in runtime's process-wide fan-out, not in the engine.
- `owned-fs.js`: the nine host-used owned-file primitives, separate from the
  run-loop entrypoint.

See the [runtime public API inventory](./README.md#public-api).

## Dependency Boundary

Only exact-pinned Pi AI and Pi Agent Core 1.11.0 and Node built-ins. No dependency
on `turn` (including its host integration), `conversation`, channels or host config.

## What This Package Does Not Own

Canonical history, conversation policy, credentials, provider routing, tool
implementations, approvals, delivery, consumer restarts or releases. The
`@mono-agent/conversation` host package owns conversation/history orchestration.

## Related Documentation

- [Runtime migration](../turn/MIGRATION.md)
- [Host orchestration](../conversation/README.md)
- [Third-party notices](./THIRD_PARTY_NOTICES.md)

## Verification

```bash
pnpm --filter @mono-agent/turn run build
pnpm --filter @mono-agent/turn exec vitest run src/engine
pnpm --filter @mono-agent/turn run typecheck
```
