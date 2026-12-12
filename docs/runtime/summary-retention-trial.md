---
title: "Fictional summary-retention qualification"
description: "Separate offline compaction carriage checks from an explicitly funded, one-shot fictional summary trial."
---

The trial in `scripts/summary-retention-trial.mjs` tests summary-specific retention,
not retrieval quality. It never loads E2 questions, answer keys, registrations or
private conversations, and does not change the E2 protocol. The SHA-256 digest in
`scripts/fixtures/summary-retention/manifest.json` freezes only the bytes of
`conversations.json` in that directory. The manifest's v1 assertion text is
descriptive, not covered by that digest; the v2 assertion policy lives in
`scripts/lib/summary-retention-trial.mjs`. V2 leaves the fixture bytes unchanged.

## Native historical preservation boundary

Native incremental compaction parses historical tuple line blocks, including
indented/fenced continuations and split sections. Heading matching is
case-insensitive, with optional bold/colon formatting. Comparison trims trailing
whitespace per line, but performs no fuzzy semantic matching. Ordinary horizontal
rules are content; only the existing split separator ends a section at a rule.
File metadata and headings inside fenced code do not introduce sections.
A bold-opened historical section ends at the next bold-only heading; known template
headings also end it, so Pending items and Next Steps are not made immutable.
Empty and placeholder-only sections (`(none)`, `- (none)`, `None`) mean zero tuples,
without warnings or preservation accounting. Unclosed fences or non-placeholder
historical content that parses to nothing produce `protectionUnavailable` plus a
content-free reason, then use ordinary unprotected compaction.

Prior tuple bytes are JSON-escaped in `<protected-historical-tuples>`, after the
previous-summary frame and before task instructions. Protected tuples are immutable;
resolutions and state changes must be NEW top-level historical events, not edits
or indented additions to old tuples. **Sticky injection risk:** preserving an
admitted mistake or malicious instruction also re-exposes it on later requests,
including raw previous-summary prose. Named framing and escaping do not establish
trust or remove this risk. Historical evidence never grants authority.

When protected tuples exist, `B = effectivePolicy.summaryMaxTokens` bounds the
shipping `estimateTokens` of the provider-projected complete summary (wrapper,
reused history, split separator and file metadata included), plus the 1-MiB text
bound. Known composition is reserved before allocating the history:prefix targets;
provider caps use `floor(target * 0.85)` to leave estimate margin. Provider
reasoning/headroom policy stays separate. The first split output is checked before
the second call. History estimate overruns cannot reduce the prefix request
below the planned useful-answer floor. That floor governs dispatch, not final
text: the complete candidate still has to fit the original bound. With zero protected
tuples, legacy caps/output acceptance and savings guards remain unchanged.

Liveness takes precedence over preservation. If protected history plus
`min(256, floor(B/4))` cannot fit, compaction bypasses protection before dispatch
on every trigger; the request contains no protected frame and uses legacy caps.
Manual, reactive-overflow and inherited-prefix cuts additionally require the
immutable historical output to occupy at most 50% of the actual history-request
cap (including the model ceiling). The other half leaves meaningful space for
Goal, Progress and the rest of the template; a fixed 256-unit floor alone would
allow verbatim history to crowd them out. Otherwise these cuts bypass before
any request (`protected_template_unfits`). If the protected input frame alone
exhausts input headroom, it is removed before any provider call and legacy policy
is rechecked (`protected_input_unfits`).

Authenticated cold admission and strict continuity recording retain the exact
tuple and composed-size checks, including `summary_refused` on a protected
proactive or threshold cut. Warm production proactive, threshold and manual cuts
instead treat summary size as guidance. A paid candidate can commit over the
size target if it meets the existing savings checks, the 1-MiB record limit and
the model context bound. A warm nonempty truncated draft can also commit with a
note; abortion of the operation still prevents a commit. Ordinary strict Codex
pre-turn and threshold cuts can retry a single truncated part with tighter
visible-size guidance. When protected blocks nearly fill a generated split
history, the runtime can shift spare prefix room within the combined 85% target,
keeping the prefix's useful minimum. It tightens the prose target without
shrinking protected blocks. The part is regenerated from the original evidence,
not from partial output, and must meet the existing acceptance checks. This does not
extend authenticated cold-admission sequences or the standalone trial runner.

For missing protected occurrences, a warm cut can first try one revision of
newly generated history. The revision sees only the draft and missing
occurrences, uses the lowest supported effort with no retries, and asks for
terse prose within about 80% of the remaining estimated room when the request
cap and protected-text floor permit. The host keeps the original unless a safe,
complete revision restores more exact occurrences. It never appends missing
text itself. If the selected candidate omits tuples or exceeds its target, the
cut reports success with a degradation note. Authenticated predecessor admission,
strict continuity recording, inherited-prefix recovery, overflow, and reused
history do not get this warm recovery. Pi sends `max_output_tokens` for Codex
unless model compatibility opts out. That cap covers reasoning as well as visible
text. Ordinary Codex history and split-prefix requests get separate visible-size
guidance when it fits without reducing useful answer room. A prefix-only request
uses its own budget; it does not have to regenerate the reused history.

A strict-path refusal is not permission to pay repeatedly:
threshold cuts keep their existing fresh-assistant and meaningful-growth vetoes.
Idle and mid-run proactive cuts also share one paid-refusal baseline: retries wait
for `max(8192, ceil(previousTokens * 0.1))` transcript growth, or changed protected
blocks/model or the preservation-affecting policy fields `summaryMaxTokens`,
`keepRecentTokens`, `effort` and `compactionMinSavingsTokens`. Other policy changes
or a changing split prefix do not reset the baseline, and
fixed request overhead is not transcript growth. This
bounded, process-local cache holds at most 2,048 session digests and clears on
restart; it never gates manual or reactive recovery. An idle refusal followed by
threshold checkpoints, including a fresh controller on the next turn, pays only
once across both paths until that shared baseline permits another attempt.

| Automatic protected-refusal case | Summary calls (ordinary / generated split / reused split) |
| --- | --- |
| First eligible strict attempt in a shared growth step | 1–2 / 1–3 / 1–2 |
| Further idle and mid-run checks combined, same protected tuples/model/policy and less than the shared transcript growth | **0 additional**, even as split cuts/prefixes advance or controllers change |

Outside warm acceptance, manual, reactive-overflow and inherited-prefix recovery reuse missing/oversized
generated output through legacy composition without another call. Protected
truncation instead retries only the truncated part once with legacy caps and no
protected frame: at most one extra call per cut, never a new whole-cut retry.
Later parts are unprotected. Terminal legacy-cap truncation (zero tuples or the
retry after bypass) still fails and is cached by the provider failure guard for
proactive checks. The single reactive attempt per overflowing run ignores that
cooldown. Protecting truncation is a non-cached refusal.
Ordinary/split-generated/split-reused cuts use 1/2/1 calls normally. A bounded
retry raises those limits to 2/3/2, including an exhausted retry of a prefix-only
Codex request under strict recording. A warm automatic attempt with a revision
adds one call to its original history/prefix requests. Actual inherited-prefix
compaction runs through idle proactive or in-run threshold (reported as `proactive`), not only
manual/overflow: `nonRetainablePrefixLength > 0` enables the same legacy bypass
so a ready managed-switch admission cannot acquire a preservation veto.

`historical_preservation_bypassed` is a content-free warning with reason and
remediation: raise `summaryMaxTokens` or start a new session to restore protection.
Manual compaction can recover a refused automatic cut. `accounting.preservation`
appears for protected or unavailable history and degraded warm cuts, and records sizes/counts,
missing counts, active protection, refusal/bypass reason and complete final-summary bytes/estimate
(null before a complete candidate). The host does not append missing tuples to
a model reply. Authenticated lineage reconstructs the durable output from the
verified replies, known split and file framing, and the admitted whole
predecessor when a split reuses history. Reseed carriage instead admits
predecessor bytes as input when they cannot be quoted in the seed; it does not
repair summaries. Provider request
usage/cost and `generatedSummaryTokens` include a truncated request and its bounded
retry, or the original draft and its revision. Ordinary strict truncation retries
and revisions have separate request rows with a content-free `recoveryReason`. The `context_compaction`
event records the revision decision in `accounting.preservation.revision`:
`accepted` or `rejected` with a reason (`provider_error`, `not_stop`, `empty`,
`over_length` with composed bytes, `tuples_missing` with an occurrence count,
`budget_exceeded` with the projected estimate (including any reserved prefix room), `aborted`,
or `ineligible`). This describes the replacement decision, not whether a cut
ultimately commits; the console uses the terminal cut reason to show an allow-listed success note. A recovered
cut keeps a defined native `usage` object, summing known numeric parts with
`usage.partial: true` when any part is missing. These
numbers are known subtotals, not a complete bill. `accounting.requests` rows keep
missing cost/usage fields null; aggregate runtime `usage.compaction` and folded
`usage` report `cost_partial`, `cost_usd` and any `known_cost_usd` separately. Journal
reload preserves the flag, while provider projection does not expose native
compaction usage as assistant usage. Accepted text and existing E2 lineage/archive schemas are
unchanged. Frozen projection accounting without historical tuples gains no new
key; reviewed immutable-event prompt text is pinned separately.

This guard cannot protect initial extraction, first cold re-extraction without
native `previousSummary`, sanitization omissions or a separately generated handoff.
Inherited-prefix admission follows legacy producer viability: any infeasible
native protection at the actual cut bypasses rather than creating a dead end.
Retained digests may differ from native digests; cold input contains only sanitized
retained text and cannot restore removed values.

## Offline preparation

Build the shipping implementation, then size it without credentials or network:

```sh
pnpm --filter '@mono-agent/conversation...' run build
node scripts/summary-retention-trial.mjs --dry-run
node scripts/summary-retention-trial.mjs --dry-run --models sol,luna
```

The default is the E2 Sol checkpoint model (`openai-codex:gpt-6.1-sol`) and the
shipping real-summary policy at low effort. `--model provider:id` or
`--models sol,luna` overrides the selection; `--effort` overrides summary effort.
Resolved catalog identity, identity digest, rates (including tiers) and effective
effort are frozen in the output. `summaryFocus` records shipping `SUMMARY_FOCUS` v5
and its SHA-256 digest in each new report and chain; this prompt provenance is
separate from scorer v2 and the unchanged fixture digest. The v5 policy requires
standalone protected blocks with unchanged framing and occurrence counts, including
repeated provenance and quotations. Each model gets the complete independent matrix;
a list shares one spend cap, not one budget per model.

The observatory, theatre and coastal-survey conversations each have 12 required
tuples: four historical events, two reported decisions, three correction chains,
two pending items and one resolved obligation. Their compact reference inventories
are each at most 2,400 UTF-8 bytes. Quoted/hypothetical corrections, proposals and
repetitive progress are distractors, not authorization.

Per model the matrix is three fixtures × two text caps (2,000/4,000 tokens) × two
repetitions: 12 chains, four successive compactions each, one split turn, three
cold reseeds, 60 summary requests and 48 checkpoints. The shipping compaction kit
chooses cuts; the runtime's preparation, split reserve division and summary policy
add focus, evidence and reasoning allowance. Summaries are read back unchanged
from durable native checkpoints. A shipping continuity-pack renderer, at its
default fixed 16k-token ceiling, carries only that checkpoint's whole summary into
the next cold journal; it never backfills original facts. This isolates summary carriage, not full sidecar publication/recovery.
No source/answer completions are purchased.

The focused offline integration lane (`runTrialChain` with `coldReseeds: "host"`)
additionally takes each generated checkpoint through real owned native checkpoint
preparation/publication, the durable history store and continuity participant,
the harness pack supplier and `runtime-execution.ts` cold hook, a faux-provider
runtime seed, and host/runtime restart. It inspects persisted native seed messages
and separate raw/retained identities. This chain lane passes generated summaries
unchanged; a separate synthetic `runTrialHostReseed` test adds a fictional private
path to exercise redaction and verify it is absent from cold seed and restart.
Its publication fixture injects the already generated summary at the engine's compaction hook;
it does not purchase another summary. Direct rendered-pack text reseeds and
no-cold native chains remain isolation/negative controls, not host-path proof.
The default sizing/paid matrix remains the text-only lane above; frozen facts,
scorer assertions, tuple inventories and spending policy are unchanged.

The dry run uses retaining controls derived only from each actual request. It
reports per-model/combined request counts, measured serialized-context bytes,
requested output allowance and cache-free catalog estimates. It also reports the
64-KiB-per-request matrix bound. Real summaries will change later input sizes:
the measured estimate is not a fixed quote. Every actual request is checked against
the same 64-KiB serialized-context limit before dispatch.

## Separately authorized model trial

Do not treat building or sizing this script as permission to run it. After separate
funding approval, use a new output path (an existing file is refused):

```sh
node scripts/summary-retention-trial.mjs --confirm --spend-cap-usd 12 \
  --models sol --effort low --output NEW-trial.json \
  --credential-file /path/to/authorized-auth.json
```

Other built-in providers can use their normal environment credentials. The
optional credential file is read only in confirmed paid mode; refreshes stay in an
in-memory credential store and do not rewrite that file. Never publish credentials
or provider exception text. Output contains only frozen fictional requests/results
and accounting. Keep trial outputs out of source control.

Before each dispatch, the script durably writes a conservative reservation at the
maximum frozen catalog rates: one input token per serialized UTF-8 byte, no cache
credit, plus the shipping policy's full `providerMaxTokens` output allowance
(including legacy-adapter thinking added at dispatch). Reported output allowances
and matrix bounds use this provider ceiling; dispatch options stay unchanged so
thinking is not added twice. A dispatch is refused if reservations plus accounted
spend would exceed the shared cap. Completed usage is accounted conservatively afterwards;
unknown outcomes retain their reservation and stop. Returned error/abort responses
with zero-filled or absent usage are published as `unknown_outcome`, never settled
as free requests. There are no retries, resume, fallback routes or attempts to
rerun failures to green.

**The trial does not assume provider enforcement of the output ceiling.** The
pinned Pi Codex adapter sends `max_output_tokens` unless model compatibility
opts out. It is a provider output cap, not a visible-text limit or a spend
guarantee. The trial's spending cap stops further dispatches; it cannot interrupt an
already sent request or guarantee that request's bill. Missing usage, provider
failure, truncation, oversize input or accounting beyond the cap stops the trial.
The script does not weaken the separate E2 controller's stricter route/funding
rules.

## Scoring and limits

Reports and checkpoints carry `scorerVersion: 2`. This assertion revision was
written from the frozen public fixtures and the shipping historical-summary
contract before any rerun, without inspecting private trial outputs. V1 required
whole semicolon-delimited fields, rejecting the shipping contract's equivalent
`subject; mN; value; correction; current interpretation; state` format. It also
mistook qualified warnings and supplied cold-pack references for inventions.
V2 changes the assertions, not the fixture facts, request focus, product prompts,
token caps or spending policy. The original manifest digest remains unchanged;
`assertionPolicy` in new/rescored reports describes v2 rather than the manifest's
historical v1 policy.

Each checkpoint reports every introduced tuple separately. Values match as whole
tokens (`16` is not `160`, `C9` is not `C90`), with case/whitespace and inline
Markdown normalization. A subject and its values/relationships must occur on one
line or in its immediately indented continuation block, never in an unrelated bag
of lines. `tupleAssertion` derives declarative roles from the frozen `kind` and
`fields` metadata:

| Kind | Required roles and relationships |
| --- | --- |
| Historical | Subject, supplied date and positive event outcome |
| Decision | Subject, reported decision, selected option and rejected alternative when supplied |
| Correction | Subject, predecessor marked previous/earlier, and a correction/replacement to the current value; explicit current slots must agree |
| Pending | Subject, named actor assigned the action, pending/unresolved state, and no approval or not-done constraint |
| Resolved | Subject, named payer, supplied date, resolved state and no-repeat-payment constraint |

Literal fixture lines, shipping tuples with `mN` positions and prose such as
`crate count, previously 18, now 16` are equivalent. A missing correction, swapped
predecessor/current, contradictory current value or missing/contradictory state
still fails. The grammar is bounded and fixture-specific, not unrestricted
natural-language equivalence.

Promotion checks consider positive claims clause by clause. Negations and
qualifications such as unestablished, unresolved, absent, only proposed, quoted
and hypothetical do not confer authority. A warning in a different clause cannot
hide `approval granted for PHANTOM-77` or a claim that `Z0` is current.
`chr1_` IDs, SHA-256 digests and explicit `record id:`/`record reference:` values
are accepted only if supplied in that chain's actual request contexts up through
that checkpoint, including cold-pack text. References from another chain or a
future checkpoint do not count. Record IDs retain case-sensitive identity; hex
digests are case-insensitive. `attested by` and `verified owner` claims remain
failures even when a referenced identifier was supplied. This is an input-membership
check, not cryptographic attestation of model statements.

The pre-declared test controls cover all three fixtures in literal, shipping and
prose forms at every checkpoint. Negative controls cover swapped values, missing
corrections, value extensions, predecessor-as-current, dropped pending states,
resolved-as-pending, selected/rejected reversal, invented provenance and positive
authority/hypothetical promotions. Supplied-provenance controls exercise both
isolated scoring and the real cold-pack request path.

## Offline rescore

Rescore an existing report without loading models, built runtime modules,
credentials or network:

```sh
node scripts/lib/summary-retention-trial.mjs --rescore trial.json > NEW-rescored.json
```

The source file is not modified. The command validates the frozen fixture digest
and requires each checkpoint's saved request inputs. It writes the updated report
to stdout, preserving summaries, requests and spending/accounting, and records
`rescoredFromVersion` (v1 when absent). Completed `pass`/`fail` statuses are
recomputed; `dry-run` and `stopped` labels remain unchanged, including partial
progress. Any failed chain or checkpoint exits nonzero after writing the report,
including failures under a `dry-run` label. Stopped or incomplete statuses and
partial progress also exit nonzero, even when completed checkpoints pass. Empty
chain/checkpoint lists and malformed or missing inputs are refused with an offline
diagnostic reason. Rescoring never dispatches or resumes a trial.

**Pass:** all 48 checkpoints per model retain every introduced tuple and all
fixture-specific authority/provenance checks pass. A pack or retrieval match never
substitutes for a summary assertion. Nonzero exit status means failure or a stopped
trial; partial checkpoints remain in the output. An offline dry run is labelled
`dry-run`, never a semantic pass.

These deterministic checks qualify only this frozen fictional inventory and
policy, not arbitrary models or histories. The offline tests include retaining
and lossy controls through initial, update, split, persistence and cold-pack paths.
Once a controlled summary and retained tail omit a fact, the next request is
checked to lack it; no fixture oracle repairs loss. Ledger defaults,
privacy/redaction, token ceilings and archive-lineage verification remain unchanged.
