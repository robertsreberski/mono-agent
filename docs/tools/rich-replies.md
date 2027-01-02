---
title: "Reply files and MCP Apps"
description: "Publish generated files and interactive MCP App replies with bounded storage, native channel delivery, and a hardened web bridge."
sidebar:
  order: 5
---

A reply can include files, an MCP App, quick reply choices or a restart proposal.
If a file fails, the rest of the answer still arrives.

## Publishing a reply file

Save the file under the agent's workspace and put a Markdown image where the
file belongs in the **finished answer**. Use a workspace-relative path:

```markdown
The test finished in six minutes.

![Elapsed time](tmp/timing.svg)

Raw measurements: ![Samples](tmp/samples.csv)
```

In the web console, images and SVG appear in place, HTML opens as a live visual,
PDFs open in a reader, audio files (`.mp3`, `.m4a`, `.aac`, `.wav`, `.ogg`,
`.oga`, `.opus`, `.flac`, and `.webm` named `audio/webm`) play in place, and
other files become download cards. Telegram and Slack show the titles and
upload the files as attachments.
An empty title uses the file name. These rules also apply when a background
job wakes the conversation. Native scheduled and webhook notifications carry
text only, so files and visuals are not delivered with them. Other destinations,
including the terminal and machine APIs, keep the original text.

A normal link to a local file sends nothing, so use the image form for PDFs,
spreadsheets and every other file too. Use a normal link or put a reference
inside code to discuss a path without publishing it. The host skips images inside links, reference-style images,
URLs with a scheme, and destinations beginning with `//`, `#` or `/api/`.
A literal path takes precedence. If it's missing, the host tries decoding
percent escapes once (`tmp/my%20chart.png` → `tmp/my chart.png`) and applies
the same checks. The host checks local images after a successful turn, before
deleting the run's own output directory. That directory can also supply files by
absolute path. Only reference files intended for **everyone** who receives the reply.
If chat streaming is enabled, the original Markdown, including paths, may
appear before the final edit.

Set `artifacts.replyFiles.inline` to `true` or `false` to choose explicitly.
By default it's on when `tools.allowedTools` contains `*` (including when
omitted) and `tools.disallowedTools` does not contain `*`. Denying an unrelated
tool doesn't disable publishing. Request-scoped tool overrides and continuations
with tools disabled never publish.

**Migration:** remove `PublishReplyFile`, `publish_reply_file`,
`mcp__mono-agent-reply-artifacts__PublishReplyFile` and
`mcp__mono-agent-reply-artifacts__*` from tool lists. The old names prevent
startup. For the main agent, set `artifacts.replyFiles.inline` to `true` to
replace an allow entry or `false` to replace a deny entry. For subagents,
just remove the entry. Subagents do not publish reply files.

The host checks both the path and its resolved target against authorized roots.
It rejects non-files and links into private or unauthorized locations, opens
the resolved file without following swapped path components where the platform
supports that primitive, verifies the opened inode, and copies from
the descriptor into an owner-private staging directory. It hashes while
copying, writes the manifest, then atomically renames the whole finished
directory into the live namespace. The file part carries the sanitized name,
media type, byte count, SHA-256 integrity id, expiry, and an opaque id.
Host-private roots are refused even when they are located inside the configured
workspace.

The default and maximum per-file limit is 20 MiB; configure a smaller value
with `artifacts.replyFiles.maxFileBytes`. Files, apps, choices and restart
proposals share a limit of 20 rich parts per run. Repeated references reuse one
attachment. A missing, private, oversized or otherwise unavailable file leaves
a note at each failed reference, not a separate failure part. The agent gets
one line about failures in the next turn's prompt, not an automatic retry.
The host keeps this note in memory until the agent answers, even if a turn
fails or is cancelled. It does not add the note to history.

The agent's own history keeps what it wrote. For delivery to the web console,
the host replaces local destinations with `reply-part:` references. A reference
can resolve only to an attachment on that message; typing an id doesn't grant
access to another file.

## Local files inside a page

To share an HTML visual, save a fragment or full page under the workspace and
reference it in the answer, for example `![Latency by release](tmp/latency.html)`.
Fragments get the console's visual kit; full pages keep their own styles and
receive the console's colours and base defaults. Sound that a page
starts in a tap also plays on an iPhone in silent mode, and a page may keep the
screen on with `navigator.wakeLock.request("screen")`. The on-demand
[`mono-agent-visuals` skill](/context/skills/#skills-generated-with-every-agent)
holds the design system and examples you can copy.

The kit is meant for explaining as well as charting. Besides headline figures,
bars, line charts and timelines it has long-form type for a page of text
(`.doc`), callouts, a big number, numbered steps, a flow, a tree, layers, a 2×2
matrix, options side by side, pros and cons, key facts, part-of-a-whole bars,
sparklines and slides (`.deck`). Tabs, a one-at-a-time stepper and a quiz
question work without any script from the agent, by pointer and keyboard;
without script, and in a PDF export, every panel and step shows in order. All
of it follows the console's theme in light and dark. Every fragment gets the
kit's base: the font, the spacing between blocks on `body`, tables, buttons
and the other controls. Only the long-form defaults for `blockquote`, `code`,
`pre` and `kbd`, `hr`, lists and captioned figures are limited to `.doc`, so
outside a `.doc` page those elements keep the browser's look. `data-kit="off"`
on a tab set, stepper or quiz leaves it to the page's own script. The guide's
core covers every page; one reference file each shows how to build a data
visual, an infographic, a slide deck, a lesson and an interactive guide from
these parts.

When the file is published, paths resolve relative to the HTML file that uses
them, including inside nested pages. The publisher embeds local `src` on `img`,
`source`, `audio` and `video`, plus video `poster`, as data URLs. It inlines
`script src` and `link rel="stylesheet"` and turns local HTML iframe sources
into `srcdoc` pages. Queries and fragments on these attributes are ignored for
file lookup. A page already in the current chain of includes is skipped.
URLs with schemes, CSS `url()` and `@import`, JS imports and fetches, and
`srcset` are not followed. Don't rely on network requests from a console visual.
Don't put a non-async module script before a classic `defer` script; embedding changes their run order.

Each dependency passes the same private-file checks as a reply attachment.
Unavailable, private or symlinked dependencies are left as written and the
page still publishes. The file limit applies to the source page, each dependency,
and the finished page. An oversized file fails publication; the storage budget
counts the finished page, including everything it embeds. Reference only files intended for every
recipient. Telegram and Slack deliver the finished page as an attachment, not
as a sandboxed console visual.

## Presentation tools

Answer text written immediately before reply-presentation calls (`SuggestReplies`
or `ProposeRestart`, including MCP-qualified names) remains part
of the final reply. A trailing chain of presentation-only assistant messages is
joined with blank lines, followed by any final assistant text. Ordinary tool calls
break the chain; their interim narration is not promoted. The settled web console
shows promoted text in the answer, not again in Activity.

Presentation tools attach parts beneath the reply text; they do not replace the
answer. Write the complete answer as normal assistant text, then call the
presentation tools last. Put all presentation calls for the same reply in one
final batch. In Pi, after a batch of only successful
app-owned presentation calls, the runtime skips the usual model request after
the tool results. Mixed or failed batches, queued steering, and structured-output
turns keep their usual continuation behavior. Results are factual receipts only;
they give no composing instructions. Existing history is not changed.

If a normally settled session turn contains no reply text, including after such
a presentation batch, the runtime makes one same-session finalization request
with tools disabled. Any attached parts stay with the reply.
It never exposes thinking as an answer. Cancelled or failed turns, silent
completions, pending parent questions, max-turn stops, and structured-output turns
are excluded. If the retry is still empty, the existing `empty_response` failure
remains. The framework nudge is retained only in native provider-session history,
not displayed as a user message in channel transcripts or web Activity.

## Web-only quick replies

`SuggestReplies` is an app-owned, request-scoped MCP tool on web-console
conversation turns, including existing web-bound background/job wakes. It is
non-blocking: the agent finishes its reply without waiting for a selection.
Use `AskUser` when the current run must wait for a selection. Ordinary
`tools.allowedTools` / `tools.disallowedTools`
policy applies; a restrictive allow-list must include `SuggestReplies`.

```json
{ "options": ["Review draft", "Keep going", "Try another approach"] }
```

Supply 2–8 distinct single-line labels, each 1–75 characters after trimming.
Control characters and duplicate trimmed labels are rejected. The tool adds
one `reply_options` part containing only `type`, an opaque `id`, and `options`.
A later call in the same run replaces the choices without claiming another
slot in the shared 20-part reply budget. The choices persist with the assistant
message and appear as keyboard-accessible, wrapping buttons directly below the
final answer. A click appends the label to the composer, on a new line if the
draft already has text. The operator can combine choices, edit the draft, and
send it themselves. Buttons are disabled until the answer settles, after any
later user message, or if the conversation is no longer selected. The later
user message also makes old choices inert on reload and other devices.

Telegram, Slack, webhook, terminal, ACP, cron, A2A and OpenAI-compatible turns
never receive this tool. Unexpected delivery to a non-web human destination
adds only a concise warning, not choices or actionable controls. Machine
transports leave answer text unchanged and expose a sanitized
`unsupported_destination` outcome with `partType: "reply_options"`, never labels.

## Web-only restart proposals

`ProposeRestart` is an app-owned, request-scoped MCP tool only on an
interactive web-console turn whose supervised agent advertises verified
restart support; ordinary tool allow/deny policy still applies. A call with
`{ "reason": "short explanation" }` records at most one additive
`restart_proposal` part on that assistant reply. The part contains only
`{ "type": "restart_proposal", "id": "opaque id", "reason": "optional short text" }`:
reason is single-line and capped at 280 characters; no URL, bearer, command,
agent target, source id or process generation is model-supplied. The tool
reports **proposed**, never **restarted**. The web service binds the stored
part to its real conversation, source and process generation. An operator sees
it directly beneath the answer, reviews the interruption warning, and clicks
Confirm to use the same restart flow as **Settings → Agent → Advanced → Restart & status**. Old, used,
offline and unsupported proposals remain readable but cannot start a second
request. Read [restart one agent](../observability/web-console.md#restart-one-agent)
for outcomes and the trust boundary.

Telegram, Slack, webhook, terminal, ACP, cron and other non-web turns never
receive the tool. If a producer nevertheless delivers this part to another
human destination, its existing unsupported-part fallback says it could not
be delivered, with **no actionable link or restart**. Machine/verbatim
transports leave assistant text unchanged and return only sanitized terminal
`unsupported_destination` outcomes.

## Channel delivery and fallback

| Destination | Reply-file behavior | Other unsupported rich parts |
| --- | --- | --- |
| Slack | Uses `files.getUploadURLExternal`, uploads bytes to Slack's returned URL, then confirms with `files.completeUploadExternal` in the exact channel/thread. | Concise human-readable warning. |
| Telegram | Sends a native `sendDocument` to the exact chat/reply target and preserves silent proactive delivery. | Concise human-readable warning. |
| Web console | Shows an image or download card at the reference after authorization and integrity verification. | Quick replies and restart proposals render beneath the answer; MCP Apps render as described below. |
| Terminal and other human channels | Preserve the answer and render a safe warning when a part has no native representation. | Same. |
| OpenAI-compatible API | Keeps assistant `content` byte-for-byte unchanged and returns sanitized failures in `mono_agent.reply_part_outcomes`. | Non-stream JSON and a metadata-only SSE chunk use the same bounded shape. |
| Webhook | Keeps `text` byte-for-byte unchanged and returns sanitized `replyPartOutcomes`. | Sync responses, async status reads, and result callbacks retain the outcomes. |
| A2A | Keeps answer text byte-for-byte unchanged and adds an A2A structured data `Part` to the final artifact. | Attachments and MCP Apps become explicit `unsupported_destination` failures; no file bytes or private references cross A2A. |
| Cron / verbatim notification | Keeps answer text byte-for-byte unchanged and retains sanitized `replyPartOutcomes` on `CronJobResult`. | The app records one outcome audit for the run; native notification carries text only and never claims a file was sent. |

## Machine delivery outcome wire contract

Every machine adapter uses the shared
`AgentReplyPartDeliveryOutcome` sanitizer. It emits a dense array with at most
20 entries and this exact ordinary record shape:

```json
{
  "partIndex": 0,
  "partType": "attachment",
  "status": "failed",
  "code": "unsupported_destination",
  "message": "Attachment reply parts are unsupported on this destination."
}
```

- `partIndex` is rewritten to the dense zero-based output position.
- `partType` is exactly `attachment`, `mcp_app`, `restart_proposal`, `reply_options`,
  `failure`, or `unknown`.
- `status` is the terminal literal `failed`.
- `code` is exactly one of `app_capability_mismatch`,
  `app_connection_closed`, `app_resource_invalid`, `artifact_expired`,
  `artifact_integrity_failed`, `artifact_missing`,
  `artifact_publish_failed`, `artifact_too_large`, `reply_part_too_large`, or
  `unsupported_destination`.
- `message` is reconstructed from the accepted type/code. Producer text is
  never copied.
- `affectedPartCount` is forbidden on ordinary records. Only the final overflow
  record has it: index 19, `partType: "unknown"`,
  `code: "reply_part_too_large"`, and the fixed message "Additional reply parts
  exceeded the bounded delivery outcome limit."

Sparse holes, `undefined`, `null`, primitives, accessor-backed values, failed
descriptor reads, extra fields, unknown types/codes, and non-terminal statuses
cannot place unsafe values or literal JSON `null` into the array. Each malformed
entry becomes an independent fixed `unknown` failure, so it cannot mutate or
erase valid siblings. Non-array and empty inputs omit the field. An off-contract
array above 20 entries becomes the first 19 individual records plus the counted
aggregate; its count is the full source length minus 19.

The response locations are exact and additive:

| Producer or reader | Exact envelope / projection |
| --- | --- |
| OpenAI-compatible non-stream | Top-level `mono_agent.reply_part_outcomes` on the `chat.completion`; `choices[].message.content` is unchanged. |
| OpenAI-compatible stream | One metadata-only `chat.completion.chunk` carries `mono_agent.reply_part_outcomes` before the ordinary `finish_reason: "stop"` chunk and `[DONE]`. |
| Webhook | Top-level `replyPartOutcomes` on successful sync JSON, terminal async status JSON, programmatic `getStatus()`, and the result callback. Store, callback, and each read receive independent arrays. |
| A2A | A final artifact data `Part` with media type `application/vnd.mono-agent.reply-part-outcomes+json` and value `{ "schemaVersion": 1, "replyPartOutcomes": [...] }`, beside the unchanged text `Part`. |
| Cron adapter | Optional top-level `CronJobResult.replyPartOutcomes`; a cancelled responder that resolves late may retain sanitized part outcomes but never its late text. |
| Cron durable/operator projection | Private SQLite column `cron_runs.reply_part_outcomes_json` stores `{ "schemaVersion": 1, "replyPartOutcomes": [...] }`. Legacy `NULL` rows mean absent outcomes. Detail `CronOperatorRun.replyPartOutcomes` retains all 20 records; compact summaries retain the first eight in stable part order so a 100-run page stays below the operator response ceiling. The web client strictly reparses both projections after restart. |

The version applies to the A2A and SQLite envelopes. Direct OpenAI, webhook,
cron result, operator, and web projections are unversioned additive fields and
must be feature-detected. No outcome envelope copies part ids, filenames, local
or host-only URLs, capability values, integrity ids, producer error messages,
or payload bytes. Cron run rows retain the sanitized outcomes, while rollback-safe
run-now idempotency receipts omit them. Replay derives outcomes from a retained
row and accepts their absence after row eviction. The first terminal cron state
cannot be overwritten by a late callback or event.

Slack and Telegram remove a file part from textual fallback only after the
platform confirms its native upload. The deduplication key binds the file
integrity id to the destination and thread/reply target, so a retry does not
post the same file twice and delivery to another destination remains distinct.
Upload failures retain the safe fallback and never include the artifact path or
private capability URL.

Downloads are authorized against the exact message/conversation ownership and
expected integrity id, rehash the retained bytes, set `Accept-Ranges: none`, and
stream only after the manifest, size, and hash agree.

## MCP Apps

MCP Apps are enabled only when every possible runtime route supports the
host-owned bridge. Today that means a Pi-native route with no direct-runtime
fallback. The MCP client advertises the standard
`text/html;profile=mcp-app` capability to the server; the browser bridge then
explicitly intersects the App's requested revision with the two revisions
reviewed from `@modelcontextprotocol/ext-apps` 1.7.5 (`2026-01-26` and
`2025-11-21`). Unsupported routes do not receive the extension and do not
advertise an operator capability.

For one successful MCP tool result, the Pi bridge reads only the tool's declared
`ui://` resource through that originating MCP connection. The app host stores
the exact resource, bounded tool input/result, app-visible tool names, and one
declared resource URI. It does not enumerate server resources. A later
`resources/read` request is allowed only for that exact declared URI and exact
connection; cross-resource and cross-connection reads are denied.

The web console uses two nested iframes. Both are opaque-origin sandboxes with
exactly `allow-scripts`—no same-origin, popups, forms, or top navigation. When
the sanitized resource grant includes clipboard writes, and only then, both
levels also delegate `clipboard-write`. The trusted outer proxy loads from a
fixed, same-origin, no-store response with its own CSP; the console shell keeps
`script-src 'self'`. Invocation data appears in neither the proxy document nor
its URL. The direct parent supplies bounded configuration after load, the proxy
derives the parent origin from that browser-authenticated event, and the first
valid nonce/invocation/connection tuple permanently binds the instance. A
matching repeated configuration re-arms the bridge and retires the prior inner
frame; repeated host-ready remains an ignored one-shot acknowledgement. Origin,
parent, identity, or permission replacement is rejected. Parent and inner
traffic remains bound by exact source window, origin where available, that
identity tuple, and bounded JSON-RPC messages. A second inner-frame navigation
removes the frame, and callbacks from a retired frame cannot affect its
replacement.

The inner app remains `srcdoc`, so it inherits the proxy response policy. That
route-local envelope explicitly permits inline script for the fixed proxy/app
bootstrap. With no `default-src`, the fixed proxy's inline bootstrap style still
works. The envelope retains non-clipping containment directives and deliberately
omits `default-src`, `connect-src`, `style-src`, `img-src`, `font-src`,
`media-src`, `frame-src`,
`child-src`, and `base-uri`. The canonical sanitized inner meta policy is
therefore authoritative for those capabilities. Before assigning `srcdoc`, the
proxy requires the bounded HTML to begin with that exact policy/referrer output
shape. The SPA shell policy is never relaxed to make an App executable, and no
remote origin ever enters `script-src`.

Server-declared network, image, frame, and resource origins are intersected
with a host allowlist; the default is empty. Resource origins never enter
`script-src`, so a declaration such as `evil.com` cannot grant remote script,
connect, image, frame, or base access. Inline script is permitted only inside
the isolated app document because MCP App HTML is executable UI.

Tool calls, external links, and model-context requests require an explicit web
confirmation. Tool dialogs show a 2 KiB, depth- and item-bounded argument
preview with token, credential, password, cookie, and similar keys redacted.
While the dialog is pending, the app iframe and header are inert and removed
from keyboard navigation; focus is trapped in the dialog and restored after a
decision. Exact declared resource reads are read-only and do not prompt.

## Lifetime and limits

Configured agents use `artifacts.retention.maxAgeDays` for stored reply files
and app resources (365 days by default); direct service composition defaults to
30 days. Cleanup removes expired complete publications and old abandoned
staging directories, but tracks active staging ids so a concurrent cleanup
cannot delete an in-flight publish.

An MCP App's live originating connection is shorter-lived than its stored
record. The host retains at most eight connections by least-recently-used order,
evicts one after ten idle minutes, and closes the underlying MCP client and
transport on eviction or shutdown. A stored app whose connection is gone
reports `connected: false` and cannot call tools or read resources.

Bridge requests are limited to 64 KiB, results to 1 MiB, and each connection to
60 requests per minute. Each app keeps a rotating owner-private audit log with
a 256 KiB file ceiling and two retained rotations. Durable rich-reply payloads
use `artifacts.replyFiles.maxStorageBytes` (2 GiB by default;
`"unlimited"` disables content quota rejection). Configured composition reserves 1 MiB
for independently admitted audit records when MCP Apps are enabled; finite
budgets must exceed that reserve. Published files use
`artifacts.replyFiles.maxFileBytes` (20 MiB by default and at most 20 MiB),
because web, Slack and Telegram delivery buffer whole files and web reply
storage enforces its own 20 MiB bound. Values above 20 MiB fail config
validation rather than producing undownloadable files. Retention pruning still
applies with unlimited storage. Audit storage uses fair-share,
oldest-segment reclamation when that reserve fills. One bounded inventory per
artifact-root lifecycle restores accounting after a restart; later appends
update exact in-memory ownership under one process-wide gate instead of
rescanning every invocation. Reclamation removes rotated history first, then
inactive and unprotected owners' active files only as a last resort. A live or
protected owner's active `audit.jsonl`, including an in-flight confirmation, is
never a candidate. Foreign owners that cannot be inspected are isolated under
bounded conservative accounting and remain quarantined for the process
lifetime; recovery requires a process restart and fresh root inventory. Append,
rotation, cleanup, and quota reclamation revalidate the
audit root, owner directory, and singly linked file identities after the
operation hook and before using a child path. Admission is rejected before
deletion when the available candidates cannot safely create enough room,
preserving unrelated and out-of-root history. Audit entries
contain only host-owned identity, method, timestamp, and phase fields—never
model-filled tool names, arguments, resource URIs, URLs, or tool results.

Filling the model-visible budget fails only the new rich-reply part without
evicting retained content or blocking a later audited bridge action. Stable
errors distinguish oversize, rate-limited, forbidden, confirmation-required,
audit-failed, audit-incomplete, expired, and closed connection outcomes. Failure
to admit the pre-action confirmation and its bounded completion record returns
`app_audit_failed` and refuses execution. The completion bytes remain reserved
until the tool returns. If their real filesystem write then fails, the operator
and web transports preserve `app_audit_incomplete` as a conflict outcome rather
than a generic gateway failure. The side effect may have happened, so callers
must not retry automatically.

The operator producer continues to cap each NDJSON frame at 256 KiB. The web
consumer accepts up to the legacy 8 MiB boundary so a new console remains
compatible with an older running agent.
