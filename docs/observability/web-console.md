---
title: "Always-on web console"
description: "Run and secure the persistent assistant-ui console for local-agent discovery, threads, attachments, notifications, and live turns."
sidebar:
  order: 5
---

`mono-agent web` is the browser operator console for every running agent discovered on this computer. It is a separate `@mono-agent/web` application built on assistant-ui's External Store Runtime and native Thread, ThreadList, Message, Composer, Attachment, GroupedParts, and ToolFallback primitives, with the assistant-ui Reasoning disclosure adapted for structured runtime parts. The service owns conversations and in-flight turns, so refreshing or closing a browser tab does not abort work.

This is the maintained first-party operator console. The former `mono-agent sessions` read-only run browser and terminal renderer were removed; use `mono-agent runs list|show` for bounded offline run diagnostics.

The web service discovers and connects to each agent's `metadata.channels.tui.baseUrl`, whose default path is `/gui`. Those legacy names remain the stable bidirectional operator-protocol identifiers.

Successful cron runs suppressed by the shared `NOTHING_TO_REPORT` classifier have
no visible message row. Compact run history remains available separately from the
conversation feed. Failures, real output and completed notification content remain
visible. A cron revision change resets that conversation's cached transcript,
including previously loaded pages, so hidden history cannot reappear from an old
browser cache. Offline cleanup preserves real text and rich replies even when an
older server marked their cron metadata silent.

For non-TypeScript clients, see [Building a native console client](./native-console-client.md)
for the versioned JSON Schema, route manifest, SSE and golden fixtures.

On macOS, the managed console uses its own `Mono Agent Console` privacy
identity, separate from managed agents and foreground Node. For an existing
managed console, use `mono-agent web restart` to migrate. Prior `node` privacy
grants do not transfer. See [macOS privacy identities](/reference/setup-security/#macos-privacy-identity-for-managed-services).

## Subagents

**Settings → Agent → Subagents**, after Providers, is where subagents are set
up. It opens with a short summary: whether delegation is on (with **Turn off**
or **Turn on delegation…**) and whether inline and persistent subagents are on;
how many run at once, per reply or in the background, and which limit decides
that; how long each run may take; and the protection subagents inherit, as
saved. **Set up background…** jumps to the setup before the profile list.
Below it, search the saved profiles or start a **New profile**. Each profile
opens in a panel (a full page on a phone, where Back closes it first) for its
description, instructions written here or kept in a file, approved model or a
specific model, effort, tools and MCP servers (shared or its own), and time and
turn limits, showing the values it inherits. Saved instructions are never
shown; the panel and Review give only their size. Removing a profile can be
undone until you save.

Further detail stays folded. **Background and limits** sets up background
subagents for a chosen count and time per run and drafts only the settings that
must change. The count is room to aim for in one conversation, not a cap:
setup raises lower limits and never lowers a higher one, and if a setting it
leaves alone (such as a low starts-per-reply budget or a job runtime cap) still
limits, it says what you'd actually get instead of reporting success.
Background subagents are persistent subagents, so they need delegation, the
`Agent` and `AgentManage` tools for the agent, persistent subagents and usable
background work. Without `Agent` the summary shows that no subagent can start;
without `AgentManage`, only one-off subagents run while the reply waits. If the
agent's tool lists can't be read, the page makes no claim either way. Setup
never removes a blocked tool and never turns persistent subagents back on by
itself: it says what stops it and offers **Turn on persistent subagents** as a
separate choice. It also names profiles that keep their own time per run, and
stops if background job storage can't be used. Background work protects its
storage with the native sandbox; the trusted-host exception is never set from
the console (see
[Unsafe trusted-host posture](../tools/background-process-jobs.md#unsafe-trusted-host-posture)).
**Approved models** lists the names that profiles may select. Each row
identifies the native runtime or Antigravity CLI and the model it approves.
Only a console and agent that both support v2 subagent settings can change
these grants. Upgrade them together; use the [manual upgrade procedure](../config/index.md#upgrading-subagents)
for older configurations.

Choose specific models for a profile, or allow **all** shared approvals,
including future additions. An explicit-only model must be selected by name.
The default is the parent's current model or a selected alias. Choose effort
for the target model; an unsupported combination must be corrected before use.
Existing instances do not gain additional routes. A cross-harness continuation
requires a fresh [handoff](../runtime/tools-and-guards.md#switching-sources).

**Approving Antigravity authorizes Google to receive tasks, instructions and
accessible workspace content**, including for profiles that allow all models.
A listing shows how many models the CLI reported, or why discovery could not
run. If the CLI isn't installed or requires sign-in, fix that under the agent's
service account. Listing is not approval. Review the model, profile access and
effective changes before saving. New profiles start read-only. See the
[access levels and saved permissions](../runtime/tools-and-guards.md#antigravity-cli-profiles).

Transcript and background job cards show live thoughts between tool steps for
native and Antigravity children when available. They do not count as calls or
become part of the parent answer. Native calls can show scrubbed input while
running. Antigravity input waits for settlement because later permission or
target updates can veto it. Steps may include scrubbed output or error text
and successful edits can show a separate plain-text diff backed by before/after text.
These excerpts can contain workspace content and are not proof of effects.
Missing detail is not an empty result.

The console stores received excerpts with their message. Long thoughts show
the latest tail. Foreground cards keep up to 64 thoughts and 128 KiB of
thought text. Background cards keep up to 50 tool rows and 32 thoughts within
128 KiB encoded, dropping older detail first. Reconnecting can recover missed
activity while the agent still has it in its 32-job cache. Unseen detail may
be lost on eviction or agent restart. See [tool preview limits](../runtime/tools-and-guards.md#antigravity-cli-profiles).

Model, effort and cost use the same fields as native activity; requested routes
are not proof of execution. A price is an estimate, a known minimum is not a
total, and unknown usage is not zero. Antigravity steering is `unsupported`;
persistent Antigravity children with edit, auto or unrestricted access can ask
the parent unless tool policy blocks `AskParent` or saved CLI settings deny MCP.
Settings describes these conditions without inspecting the CLI’s settings file.

## Reviewing delegation, tools, and sandbox settings

In **Settings → Agent → Advanced → Capabilities**, expand the capability to
edit. **Review changes** checks the whole draft against the agent's saved file
and shows changes to execution, protection, data recipients, or model usage.
**Save only** applies on the next start. **Save & restart** is offered only
when the Console can verify managed restart and recovery. Changed MCP or
prompt file bindings and newly activated or changed browser bindings require
Save only.

- **Delegation:** profiles, approved models and limits are edited in
  **Subagents** (above). Peers stay here. Removing or renaming a peer alias
  leaves existing peer threads under their old alias.
- **Tools:** Default is distinct from an explicitly empty list. Deny rules
  take precedence for built-ins. Unrecognized existing tokens remain in the
  file until removed. Bind a trusted MCP file and edit the supported selectors
  in Capabilities. The Console lists bounded server names and transport
  classes; edit server definitions and connection details in the owner terminal. Desktop permissions are
  still granted in the operating system, not the Console.
- **Sandbox:** the first sandbox setting can activate native protection with
  network access off and commands stopped on sandbox startup failure. Preview
  doesn't probe the engine. With Protection Off, network and folder settings are
  retained but disabled; ProcessJobs may still require native protection.

- **Web search and Web fetch:** order the providers and review which services
  receive queries, URLs or content. Review host-wide quotas and cooldowns,
  and the browser command and scripts used by automatic rendering. Rendering
  needs Local in the fetch chain. For **Browser command**, **Use default**
  removes the override: the service `PATH` takes priority over the app's own
  copy. Typing `agent-browser` explicitly rules out that copy. See
  [browser command changes](../reference/console-settings-trust.md#browser-command-changes)
  for Review, Undo and legacy blanks. Browser command editing is unavailable
  on Windows.
  Use the existing masked Parallel search/fetch and hosted Ollama
  cards to add keys after saving their configuration. An unbound hosted Ollama
  destination is unavailable; an ordered chain can still use its other backends.
- **Provider definitions:** create and edit endpoints, model allowlists,
  capabilities, pricing and Pi request options. A new endpoint cannot shadow
  a Pi built-in provider. Save and restart before routing to a newly added
  provider; selecting the new route takes a separate save and restart. Review
  refuses to strand a configured text route. Use **Providers** to manage Pi
  sign-in; custom-provider keys stay in the terminal. Detach a bound key and
  restart before changing Type or Address, or removing the provider. Legacy
  provider arrays and auth store paths remain terminal-owned.

File-tool folders resolve relative to the agent folder. Sandbox folders resolve
relative to the workspace. New file and executable references must pass local
owner and path checks; a missing path and an unsafe path receive the same
refusal. Executables are bare names on the durable `PATH` or absolute paths,
not command lines. See [Console settings path trust](/reference/console-settings-trust/)
for symlinks, trusted groups, and what Review discloses. Edits are bounded to 64 per review, 32 entries per list and
8 KiB per inline prompt. Oversized saved lists aren't truncated to fit.

**Undo** reviews effects before restoring the exact prior file. Recovery of a
failed managed restart shows those effects before **Undo & restart**; the
owner-terminal `mono-agent restore-settings` displays them before asking for
confirmation and does not start the agent. Stored credentials are not part of
settings Save or Undo. Older Consoles cannot bypass the newer Undo review.

## Start it once

On Linux, use the [systemd user-service backend](./linux-services.md) for
`web start`, `stop`, `restart`, `status`, and `logs`. Its runtime is unmanaged
and HTTPS routes are configured separately. The managed launchd/Tailscale
lifecycle described below applies to macOS.

On macOS, install and start the managed service:

```bash
mono-agent web start --theme ocean
mono-agent web
```

Bare `mono-agent web` is read-only: it prints service status, the usable URLs, and lifecycle help. It does not start, stop, or rewrite the service. A fresh install binds `127.0.0.1:5050`; `--host <addr>` (for example `0.0.0.0`) widens the listener explicitly, and an existing managed service keeps the bind it was published with.

```bash
mono-agent web start --theme ocean  # install/start with a distinctive shell
mono-agent web start --name "Flockbox"  # label tabs and the installed PWA
mono-agent web start --share-tailnet  # macOS: publish an owned Tailscale HTTPS route
mono-agent web stop
mono-agent web restart
mono-agent web status --json
mono-agent web logs
mono-agent web run         # foreground service, including non-macOS hosts
```

`--loopback` (the fresh default) binds `127.0.0.1`, `--host <addr>` binds wider, and the bind narrows the HTTP listener only — not every way the console can be reached. A managed macOS `start`/`restart` re-verifies an existing mono-agent-owned Tailscale Serve HTTPS route and publishes one only when asked with `--share-tailnet`; the foreground `run` command never configures Serve, `stop` removes only the exact route mono-agent owns, and no mode removes an unowned Serve handler, reverse proxy, or tunnel that already points at the port. The lifecycle status records the effective bind, theme, console name, and any owned Tailscale route so later commands operate on the same service rather than guessing; `mono-agent web` prints the effective URLs, `mono-agent web status --json` prints the listener and the owned route as separate fields, and `tailscale serve status` shows the Serve route. An installed service is never re-bound to the fresh default: a stopped install's bind/port/theme/name are recovered from its LaunchAgent definition, and an unreadable definition fails closed before anything changes.

## Export a conversation as PDF

Open **Conversation actions → Export as PDF** on desktop or mobile, including
archived conversations. Rendering is server-side, with no print dialog or
client-side PDF renderer. The PDF downloads directly. While it generates, the
action is disabled
and a status remains visible after the menu closes. Failures give a clear error;
open the menu again to retry. The ready **Download PDF** link remains available
until dismissed or you leave the conversation. On an installed iOS PWA, tap this
link if the automatic download is not offered; iOS may show its PDF preview and
Save to Files handoff. A physical installed-iOS download is not automated proof.

The document contains the title, UTC export date and the whole retained durable
transcript, not just the loaded screen: authored user messages, quotes, final
assistant reply text and attachment names. Earlier tool-time narration, thinking,
tool inputs/results, jobs, subagents, telemetry, errors, system/compaction notes
and imported context wrappers are excluded. Check the document before sharing:
ordinary message text and files can still contain personal information.

Applied steers appear once as user messages; pending/queued/uncertain inputs carry
a status, while cancelled unconsumed inputs are omitted. Running assistant drafts
are omitted with a notice. Settled partial replies are labeled incomplete. Actual
visible final replies from scheduled or notification turns remain messages; host
prompts, synthetic silence and activity-only cards do not. Attachments-only
messages retain their attachment names.

Markdown headings, lists, emphasis, code, tables and safe links are supported.
Grid table cells are plain text; inline formatting and clickable links are not
preserved there. Interactive apps and math are not rendered. PNG/JPEG attachments
use natural size (downscaled to fit). Owned Markdown images render at their
authored position, without a duplicate at the message's end; remaining
attachments follow the text. Image-bearing tables flow in row/column order with
column labels. Remote, unowned and data-URL images remain short placeholders and
are never fetched. Only already-owned uploads or message-bound agent artifacts
can be read, the console's stored copy first, so pictures export while the agent
is stopped; remote image URLs and local paths are never fetched. Unsupported,
expired, offline, corrupt or over-budget files get named placeholders.

HTML pages, Mermaid diagrams, SVG, WebP and GIF are drawn where the answer places
them, as the console first shows them in its light scheme and its theme, on
white paper: a page 640 CSS px wide and as tall as it reports, up to
16,000 px; a diagram in the console's renderer and colours, up to 560 px tall; an
image at its own size, shrunk to fit 640 by 1,500 px and the PDF column. A
page's own fills and cards stay. Each picture has a small muted caption: the reference's
label, or the file name when there is none (a diagram's own title). SVG, WebP and
GIF gathered below an answer follow its text as pictures; an HTML page gathered
there stays a named file, as in the console. PDFs, audio and other files stay
names. A drawing that fits on one PDF page is kept whole, on the next page when
the rest of this one is too short. A taller page starts in the space that is
left and is broken where each PDF page ends, on a quiet row (one colour across
the page) where one exists, at full width and never shrunk; a new PDF page comes
first only when less than about a fifth of a page is left or no quiet row fits
there. Past 16,000 px the PDF says the rest is not included. A page whose height
keeps changing (a timer, an animation) is taken as it is after 3 seconds. Text
stays selectable; the pictures are images.

The drawing uses a browser already installed on the console's computer (Google
Chrome, Chromium or Microsoft Edge, in the usual macOS and Linux places); nothing
is downloaded and there is no setting. It starts headless, without a window or
Dock icon, only for an export with something to draw, in a fresh temporary
profile with Chrome's own sandbox on, and is killed with every helper process
and its profile removed when the drawing ends, fails, times out, the download is
cancelled or the service stops. Every request it makes is answered by the
console itself: the page with the `/visual` route's exact document and headers,
and the console's own built assets; DNS, proxied connections and WebRTC are
refused. Starting the browser has its own 20 seconds.
Each item then has 10 seconds to draw, and its file 10 seconds to arrive when
the console has no copy; a page that does not finish in time, or one
that cannot be drawn, is a named line (for example `[Page not drawn: Weekly
visitors — it took too long to draw]`) and the export still succeeds. Without a
browser the reason is said once, under the export date, each page or image is a
short named line (`[Page not drawn: Weekly visitors]`) and each diagram stays
its code.

Exports are bounded: 2,000 stored rows / 32 MiB source JSON, 2 MiB message text /
200,000 characters each for a message's text and its quote (separate limits),
100,000 Markdown nodes / 32 nesting levels,
20 table columns / 1,000 rows, 500 PDF pages / 32 MiB output, and a 30-second
deadline, with 60 seconds more when there is something to draw. Only one export
runs at a time (retry if busy). Images are limited to 20 attempts, 5 MiB each /
20 MiB total, 4 megapixels each / 16 megapixels total. At most 20 pages,
diagrams and images are drawn, from files of 5 MiB or less; their PNGs share
the 20 MiB image budget and are limited to 200 megapixels together, enough for
one 16,000 px page and several ordinary ones.
Oversized conversations fail explicitly rather than exporting a truncated tail.
No export is stored on the service; the generated download remains in browser
memory until dismissed or navigation. No configuration is needed. The existing
trusted-network/Host/exact-origin boundary applies: there is no application login.

PDFKit and unified/remark (MIT) generate the file in a bounded Node worker.
Bundled Noto Sans regular/bold and Noto Sans Mono TTFs are SIL OFL 1.1 licensed;
see [font provenance and license](https://github.com/robertsreberski/mono-agent/tree/main/packages/web/assets/pdf-fonts). Latin (including
Polish and German), Greek and Cyrillic have embedded fonts. CJK and color emoji
have no fallback and unsupported glyphs may appear missing. This is not an
all-script Unicode font collection. PDF.js is test-only, not a runtime dependency
or browser bundle input.

## Voice messages (opt-in)

Use **+ → Record audio → Stop recording** to add a normal removable
audio attachment. Keep typing or add other files, then use the ordinary **Send**.
Stop never submits. There is no separate voice composer or voice-only Send.
Only recordings made through Record audio are automatically transcribed; audio
chosen through Upload files is unchanged. During an active response you can
prepare recordings, but attachment-bearing Send waits until the response ends.

At Send, the browser freezes authored text, quote, attachment order, effective
model/effort/context settings, ownership and an explicit attempt UUID before
awaiting thread creation or transcription. It transcribes recordings serially
within one 150-second preparation deadline and composes filename-associated,
numbered transcripts with authored text once, then uses the existing synchronous
submission/receipt path. Successful transcripts are cached only in bounded
attachment/attempt memory, keyed by immutable upload ID. Preparation failures
send nothing and restore owned content without overwriting newer drafts. An
uncertain dispatched attempt stays separate from newer work; Check / retry send
reuses its exact prepared payload/settings/UUID, without retranscription.
Recovery actions appear only when available. If you changed your browser
choice, the recording keeps its original choice and shows it beside Retry.
After navigation loses ownership or reload, recovery reads only saved
thread/receipt references: it never reconstructs
or automatically resubmits a request.

Voice is disabled unless the console owner configures a server-side local
OpenAI-compatible transcription service or operator-managed proxy. No browser
speech service, automatic cloud fallback, provider credentials or agent-config
selection is involved. Create an owner-private regular file (mode `0600`, not a
symlink) named `voice.json` in the web state root, normally `~/.mono-agent/web`:

```json
{
  "transcription": {
    "endpoint": "http://127.0.0.1:50123/v1/audio/transcriptions",
    "model": "local-whisper",
    "language": "en",
    "timeoutMs": 120000
  }
}
```

`endpoint` and `model` are required; `language` is optional and `timeoutMs`
defaults to 120000 (integer range 100–120000 ms). Unknown fields, URL credentials,
query strings/fragments and non-HTTP(S) endpoints are rejected. The file is
bounded to 8 KiB and preserved by console state reset; invalid explicit config
fails startup safely. Configuration is read at service startup. Embedders can
supply `CreateWebServiceOptions.voice: WebVoiceConfig | false`; `false` disables
voice even when a file exists. This file is web-owned, not an agent config key.
Endpoint/model values never enter browser bootstrap, logs or error messages.

The configured endpoint must accept OpenAI-style multipart `file`, `model` and
optional `language`, returning JSON `{ "text": "..." }`. Redirects and direct
cloud credential management are unsupported. It must decode the browser's actual
WebM/Opus, MP4/AAC (Safari/iOS) or Ogg/Opus container; there is no transcoder.
Format rejection is visible and does not create a user request. Accuracy depends
on the device, speech, model and service; synthetic tests do not establish it.

Browser recording needs HTTPS (or localhost), `getUserMedia` and MediaRecorder.
Insecure LAN HTTP cannot access the microphone; use your existing trusted HTTPS
route, not a broader listener. The existing trusted-local/LAN/tailnet access
boundary remains unchanged: there is no application login and origin validation
is not authentication.

Recording has no fixed duration cutoff. Capture is limited to 10 MiB or the
stricter remaining upload byte/count budget; very long recordings can still hit
provider limits. Cancel, navigation, hiding the tab or unmount releases active
capture. Stop creates a correctly typed File and uses ordinary staged upload,
progress, removal and recovery. Staged files expire under the normal 24-hour
policy; after Send, audio is retained as a normal committed conversation
attachment, alongside transcript text. It is not persisted in browser storage.
There are no server-side recording markers, transcript caches or preparation jobs.
Explicit playback uses bounded local/same-origin Blob URLs, never autoplay;
Download keeps the normal forced-download/no-sniff boundary.

Bootstrap no longer emits `voice.maxSeconds`. It is deprecated and optional in
the v1 read schema solely for older-server compatibility; clients must not treat
it as a current recording-duration promise. Pin/update strict generated native
decoders before adopting this package version.

`POST /api/v1/threads/:id/transcriptions` accepts raw uncompressed audio with
`Content-Type: audio/webm`, `audio/mp4` or `audio/ogg` (recognized codec parameters
allowed) and a mandatory exact `Origin`. It returns `{ "text": "..." }` without
submitting anything. Thread admission and concurrency reservations happen before
buffering. It admits two operations globally and one per thread, without a queue;
uploads have a 30-second deadline and actual-byte cap. Provider responses are
limited to 64 KiB and transcripts to 8,000 characters. Responses are `no-store`;
cancel, disconnect, timeout and shutdown abort provider work and release capacity.
An absent bootstrap `voice` capability on an older server means unavailable.

## Console identity and curated themes

By default every console identifies itself with the operating-system hostname.
The Dashboard header shows that name above the selected agent, the browser
title is `<name> · mono-agent`, and an installed PWA is named
`<name> · mono-agent Console` with `<name>` as its short name. Android uses the
short name as the home-screen label. This makes tabs and home-screen
installations distinguishable even before opening a thread.

Override the hostname with `--name` on `start`, `restart`, or `run` when the
machine hostname is not what belongs on a phone home screen:

```bash
mono-agent web start --name "Flockbox"
# Later, restore the hostname-derived label:
mono-agent web restart --name -
```

The label is 1-80 characters on a single line. Like `--theme`, it is persisted
in the managed service record and re-baked into the LaunchAgent arguments, so a
later restart without `--name` retains it and `mono-agent web status` prints the
effective value (or `— (machine hostname)` when unset). The documented `-`
value is a reset sentinel rather than a literal label. It is a machine-level
service flag: the web console deliberately reads no agent `--config` or
`--env-file`. On Linux the same value is persisted into the systemd user
unit's arguments instead of a LaunchAgent.

Android captures the launcher label when the PWA is installed, so an already
installed console keeps its old name until it is reinstalled.

Choose one of four curated shell/accent themes on `start`, `restart`, or the
foreground `run` command:

```bash
mono-agent web start --theme evergreen    # default green
mono-agent web restart --theme ocean      # blue
mono-agent web restart --theme plum       # purple
mono-agent web restart --theme terracotta # warm orange
```

Managed lifecycle state persists the selection. A later restart without
`--theme` retains it, while a pre-theme service record upgrades to `evergreen`.
`mono-agent web status` prints the effective value. Themes intentionally affect
the navigation shell, accent controls, browser chrome, and PWA background; text,
online/degraded state, warnings, and destructive actions keep shared semantic
colors. Theme choice is explicit rather than inferred from the hostname.

## Console updates

**Settings → Console → Updates** (or **Settings: Updates** in the command
palette, which works even when no agent is discovered or selected) opens a
host-level view of what the managed console's install offers and lets you apply
it on eligible hosts. The top of the view shows the installed build and the
target side by side, how far the install is behind (commits, and releases
newer than the installed build's version when the host can count them from the
target's CHANGELOG), **Update all** and **Check now**. Below it, a statistics
strip counts agents on the target and agents that still need a restart, and
shows the last check and the last update with how long it took. The web
console is never counted as an agent. **What's new** lists the user-facing
CHANGELOG entries the target brings over the installed build, grouped by
release, each with its first sentence and the rest behind **More**. Entries
that only moved into a release section between the two builds are not
repeated. The list is bounded; when entries were left out it ends with
"…and more". When the host cannot read both CHANGELOGs (for example on an npm
install), the view shows the release notes, then the commit subjects; on
nightly the commit list stays available as its own disclosure. All of this is
plain text. **Agents** lists each agent with its running build and a state such
as **On target** or **Needs restart**, followed by agents managed elsewhere or
of unknown ownership. **Web console** is its own card, because it serves this
page and restarts last. The channel, source, builds, build tool and background
checks are under **Install details**. The update icon appears in the dashboard header only when an update is
available or at least one owned service needs a restart, and opens the same
view. **Check now** asks the host to refresh; the button is disabled while a
check runs, including a scheduled check, which the open view follows until it
settles; if the host has not confirmed the end of its check after about two
minutes, the view says the status is not confirmed, re-reads slowly and offers
**Refresh status**. A repeat check within a minute of an outbound check for
the same channel and settings shows the latest result instead of contacting
the upstream again; switching channel, or a check that needed no upstream
request, is never held back. Right after the console starts, while it verifies
itself and builds its first snapshot, the view shows "Loading" and retries
shortly; the header icon stays hidden until then.

The console serves cached host state from memory (`GET /api/v1/host/update`,
no network and no git or launchd calls per request) and only checks on **Check
now** or on its background schedule: shortly after the managed console starts
and then about every 6 hours, unless the host's update policy opts out with
`"autoCheck": false`. What a check contacts depends on the install and channel:
nightly on a source checkout fetches from the trusted git upstream; stable on a
source checkout reads the npm registry and fetches the release tag from the git
upstream; stable on an npm install reads the npm registry and requests the
GitHub release notes only when an update is offered; nightly on an npm install
asks the trusted upstream for exactly `main` and the installed release's tag
(one `git ls-remote`, nothing is cloned). On stable, upgrade an npm install
with npm (`npm update -g create-mono-agent`, or `npm update -g @mono-agent/app`
for a direct host install); the view says stable is check-only there. Choose
the channel using the enrolled install on the host with
`mono-agent update status --channel <stable|nightly>`. If Updates reports a
policy mismatch, use the enrolled install; changing the channel from this
install cannot take over a live policy. If the console says the binding needs
a refresh, the policy already names this checkout in an older format: choose
the channel from this checkout on the host. Repair or remove an invalid policy
on the host before retrying. The console never chooses a channel, path or upstream.

On Linux, a console running as the `mono-agent-web.service` systemd user
unit shows the same status, check and service roster (agents and the console
from their systemd units), but **Update all** and **Update** are not offered:
the host explains that applying is not supported on systemd hosts yet and
names the manual steps. See
[Linux background services](./linux-services.md#updates).

On an eligible managed macOS source checkout, use **Update all** or **Update**
next to an owned agent or the web console in the service list. Confirm the
shown target and restart scope. The same background updater as
`mono-agent update` builds the target, then restarts only the selected owned
running services that need it. Busy agents are interrupted, normally stopped
agents are not started, and services managed by another install are left alone.
If an earlier update left a selected service stopped mid-restart, a new update
can retry it. Services that changed ownership, state, or definition after
planning are not restarted under the stale plan. A console left offline after
a failed replacement must be recovered from the host.
If selected, the console restarts last, and the page briefly loses its
connection. It reconnects and reads the latest operation and each service's
result without clearing drafts or retrying Apply. When the update succeeds, the
page switches to the new console build on its own, unless a turn is running or
a reload would lose something unsent (see [Staged updates](#what-the-browser-fetches)). If the console stays
offline, run `mono-agent update status` on the host for details. See the
[`update` command](/observability/cli-reference/#update).

While an update runs, the view shows a progress bar split into its parts:
preparing, the build, the checks before anything restarts, the agents and the
console. Each part fills by the steps the host has recorded, never by a time
estimate. A completed part with usable host timestamps shows how long it took;
the current step shows its elapsed time. Under the bar, the current step is
named with its count, for example **Installing dependencies · step 4 of 6**,
**Validating agent folders · 8 of 14** or **Restarting kestrel · 8 of 14**,
together with the time since the update started. The agent count, the current
step's count, the bar and the spoken milestones all count the same agents;
agents left alone because they changed since planning are counted
separately, never as updated. During the checks,
the host inspects every selected service, validates each agent's folder and
prepares the new runtime before it stops anything, which can take a few
minutes on a large host. The agent list highlights the agent restarting now
and what it is doing (preparing its runtime, replacing the worker, waiting for
it to report ready, verifying the new build), marks each finished agent with
the time it came back, and lists agents the update leaves alone after them.
The web console has its own card with its restart step and a note when the page
is reconnecting. If the updater ends without finishing, the part it was in is
marked as stopped, the parts it never reached stay waiting, and nothing is
shown as still in progress. Screen readers hear one short announcement per
part, at most one agent count every 30 seconds, Apply feedback such as a
refusal, progress becoming unreadable or readable again, and the result, never
the ticking time. The updater writes these sub-steps to an owner-private
`~/.mono-agent/updates/apply-progress.json` beside the journal, which stays the
record of what happened. The file is advisory: it is not synced to disk, the
updater never waits for it, and the console uses it only for the runner attempt
that wrote it (a resumed move never shows the previous attempt's steps). The
runner log also records how long each check took. A console from before this
view shows the earlier coarse progress instead. The bar appears once the
console runs this version; the check counts and restart sub-steps appear from
the first update started from an install already running this version,
because each update runs the updater of the install it starts from.

On an npm installation whose channel is nightly, the view offers **Move to
managed clone** instead (all services only). The confirmation states that
the host first creates and builds the managed clone in its private update
directory (about 4 GB of disk, typically 10–30 minutes, nothing stops before
it is built), then restarts every running agent of the install on the
clone, busy ones included, and the console last. Stopped services and
services managed by another install are left alone, and the npm
installation is not changed. Progress shows **Creating the managed clone…**,
then the build and the restarts; the page reconnects to the clone's console
after it restarts and reads the same progress. After a successful move the
view names the clone's CLI command for the host
(`node "$HOME/.mono-agent/updates/source/repo/packages/app/dist/cli.js"`).
If the move stops after it began moving services, the view shows **Move not
finished** and an explicit **Resume move**: the confirmation binds the same
frozen target and the host's current revision of the move, so a stale or
repeated confirmation is refused and nothing else can be applied until the
move is resumed. If a move fails or is abandoned before any service stops,
its partial clone is set aside on the host without changing the services or
policy. Check again and confirm a new move. If the checkout location contains
mixed or unrecognized files, inspect it on the host first.

Before **Update all** or **Move to managed clone** is offered, the host runs
the same read-only checks as `mono-agent update`
([readiness](/observability/cli-reference/#update)). When any of them would
refuse, the view says **Update blocked** or **Move blocked** and lists every
reason together. Each reason names the affected services by display name with
their ownership reason, for example an orphaned controller whose install was
removed, and says what to do next on the host. When none would refuse, the
facts show which pnpm the build would use. On an npm installation the move is
shown as a **Nightly move candidate**, never as available, together with what
is verified only when the move runs: the target's pnpm, its history, registry
access and the build. A move or update that fails shows its cause and next
step in the progress panel, or under its history entry. The view shows only
fixed host text, opaque service IDs and display names; host paths, launchd
labels and tool output never reach the browser, and older hosts show their
single reason as before. A long list of services shows the first few and
says how many more there are. The console keeps the host's readiness
assessment for up to 5 minutes and shows when it was made: **Check now**
and the end of an update or move assess again, and status refreshes in
between reuse it. When the target or the host's update inputs changed since
that assessment (for example a check from the host's CLI), nothing is
offered: the view shows it is checking until the host has assessed again. The view cannot prove future registry access, build
success or a later change on the host. The host re-checks everything when
you confirm (it never reuses that assessment), and a reason that appeared
after the view was read is refused with every reason's fixed text and next
step. The header icon and the Settings badge say **Update blocked** in the
same cases as the view, including after a failed check while the last
comparison is still shown.

A current successful check is required to apply. If the target changed or the
check expired, use **Check now** and confirm again. A foreground `web run`,
an unsupported platform or install, or a console that cannot verify its loaded
service against the controller record cannot apply. An older managed console
may need a one-time `mono-agent web restart` on the host to record its install.
A console build from before the two-command `update` reports the new policy
as invalid until the console itself is updated.

Console-started updates are enabled by default for eligible hosts. To opt out,
set `"allowConsoleApply": false` in `~/.mono-agent/updates/policy.json` on the
host. **Check now**, progress for CLI-started operations, and applying from the
host CLI are still available. The exact-Origin check protects against
cross-origin browser requests; it is **not authentication**. Anyone who can
reach the console on an opted-in host can trigger an update and restart
services. Use the host firewall or tailnet policy to control who can reach it.

## Console time tracking

**Settings → Console → Time tracking** estimates how long the console is actively
used, overall and per conversation. It is off until you turn it on.

- **What counts:** a console window is visible and focused, and you clicked,
  typed, scrolled or touched it within the last 2 minutes; reading counts until
  then. Agent runs, streaming replies, background tabs and notifications never
  count, and neither do refreshes or other events the console makes itself.
- **Where it goes:** time while a conversation's messages are on screen counts
  toward that conversation, its agent and its current project. Everything else
  (dashboard, projects, Settings, a phone's conversation list, a conversation
  that is still loading or failed to load) is other console time. Time in a
  conversation you later delete stays in the total as other time, even if a
  new conversation later reuses its id.
- **Who it covers:** one record for the whole console. Every browser and device
  that opens this console shares the setting and the history, and anyone who can
  open the console can read it, device names included. Tabs or devices in use at
  the same moment count once in the total; the record cannot tell people apart.
- **Named devices:** each browser profile is a device. Once tracking is on, it
  keeps a random key in this site's storage (removed when tracking is turned
  off; never read from the hardware, the browser or the network) and starts as
  **Browser N**. Name it under **This browser**, for example "Kitchen laptop";
  a rename also relabels its earlier time. Another browser, another profile, a
  private window or clearing this site's data is a new device. A browser whose
  site storage is blocked keeps counting in the total, shown as **Unnamed
  browsers**, as is time beyond the 64-device limit. **By device** in the report
  shows each profile's own time for the range; devices used at the same moment
  each count it, so devices can add up to more than the total.
- **What is stored:** on the console host, in its owner-private state, for 90
  days: which 5-second slots of each minute were active, which conversation was
  on screen, and on which device, plus each device's name and a salted hash of
  its key. No messages, titles, clicks or keystrokes. Deleting history deletes
  every device name and changes the salt, so a browser's old key cannot be
  matched to anything after the deletion.
  Minutes older than 90 days drop out of every report (and of `web time`) at
  once; the running console deletes them from the file in its hourly cleanup, so
  a stopped console keeps them on disk until it next runs.

Choose **Today**, **7 days**, **30 days** or a **Custom** range of up to 90 days
within the retained history; days follow your browser's time zone, which is
shown with the report, including 23- and 25-hour days at daylight-saving changes.
Select an agent, a project and then a conversation to narrow the totals and the
daily chart; **Open conversation** goes there. **Pause** stops recording and
keeps history; **Resume** continues. **Delete history…** deletes all recorded time
and leaves tracking as it is; **Turn off and delete history…** does both. Both
ask for confirmation. `mono-agent web time [--date YYYY-MM-DD] [--days 1-90]
[--json]` prints the same report, devices included, from the console host's
state, read-only and without the service running. `mono-agent web reset --all --yes` also removes it.
Schema 51 adds the history tables; back up stopped state before upgrading, as an
older console refuses the upgraded database.

## Security boundary: trusted network, no login

The console intentionally has no application authentication or multi-user accounts. Anyone who can reach its HTTP listener can read retained conversations, upload files, cancel turns, send instructions to every discovered agent, and operate provider-authentication flows. Treat the listener as an owner-equivalent operator surface:

- run it only on a trusted LAN or tailnet;
- when other devices must not reach it, keep the foreground `mono-agent web run --loopback` and confirm nothing else publishes it; a managed `start`/`restart` re-verifies an existing owned Tailscale Serve route and publishes a new one only with `--share-tailnet`; `web stop` removes that exact owned route, and no mode removes an unowned Serve handler, reverse proxy, or tunnel that already points at the port;
- do not publish port `5050` through a public router, tunnel, or unrestricted reverse proxy;
- keep operating-system and Tailscale network admission controls as the access boundary.

Neither the bind nor the absence of a mono-agent-owned route proves local-only access: other proxies, tunnels, or routes are not inspected. Inspect `tailscale serve status` and your own proxy configuration before relying on loopback for local-only access — this matters most for a machine that ran a managed console before. A managed `--share-tailnet` failure is reported with a nonzero exit and the healthy local console stays running; it never claims the route was published.

Accepted risk: anyone who can reach the console or the operator listener can operate the agent, including local users and processes and model tools with localhost/all networking or sandbox off; authentication is deferred.

The server rejects unexpected Host/Origin combinations and does not enable cross-origin API access, but those checks are browser request-integrity controls, not authentication. Cron mutations additionally require an explicit agent-side opt-in, a source-qualified job route, and an agent-issued confirmation; those gates do not turn the web console into a multi-user authenticated application. Plain LAN HTTP is not encrypted. Tailscale transport protects direct tailnet traffic, while Tailscale Serve provides browser-trusted HTTPS when available.

Cron read routes are keyless. The retained cron config-view proxy reuses the agent's source-annotated field view; it can return the already-visible job prompt, but never reads the console-discovered config path or exposes arbitrary keys and credentials. A stopped or failed cron registry degrades only the advertised cron capability—agent liveness still returns from `/v1/info`.

Provider-auth routes are keyless.
This does not add a separate authentication boundary; the trusted LAN/tailnet
and operating-system admission controls remain the boundary.

At startup, mono-agent inspects the existing Tailscale Serve configuration. It prefers HTTPS `:443` only when free; otherwise it chooses the first free port in `8443`–`8499`. It never resets or replaces another Serve handler. Ownership is recorded locally, and `web stop` removes only the route this console created. If the first route cannot be created, the local/LAN service stays healthy and status prints the direct URLs plus remediation. If a restart cannot migrate an existing owned route to a changed app port, mono-agent restores the prior worker and exact route and exits nonzero.

## Discover optional capabilities

Open **Settings → Agent → Advanced → Capabilities** to see six expandable groups:
**Identity & models**, **Memory & context**, **Delegation & background**,
**Tools & web**, **Channels & automation**, and **Host & storage**. Select a group,
then a capability. On a keyboard, Tab to a row and press Enter or Space to
expand it. Identity & models and any group that needs attention start open;
your expansion choices are kept for the Settings visit.

Each capability shows a purpose and a state. A row that needs attention shows
its next step while collapsed. **Not reported** means the agent didn't supply
that information, not that the capability is disabled. Expand a row to see
reported values and any supported controls. A **Terminal** marker means the
setting is managed in the agent folder; **Manual setup** links to its guide.
Inspecting a memory tier doesn't select it for the agent.

On supporting agents, eligible rows still offer **Enable Memory Lite…** and
**Enable cron controls…**. **Turn on delegation…** reviews Subagents and any
required `Agent` allow entry before saving; on agents that offer the
**Subagents** settings page it sits in that page's summary, and Capabilities
links there. **Configuration recovery**, below
the groups, offers **Undo last console save…** while the save fence holds.
The tree doesn't accept arbitrary config patches. Older agents with read-only
discovery retain manual guidance; versions that don't report capabilities show
an explicit unsupported notice. Tracing is already enabled; removed exporters
can't be enabled here. For an Enable walkthrough, see
[tutorial step 5](/getting-started/tutorial/#5-turn-on-one-feature-from-the-capabilities-page).
Use the [feature tour](/getting-started/feature-tour/) to find a feature's owning
console or config surface.

### Review and save agent settings

On supporting agents, **Identity & models** lets you edit Name, primary and
ordered fallback models, ordinary sessions, compaction, and runtime limits.
**Default** means no authored value; **Use default** removes an explicit value.
For model thinking, **Provider default** removes the effort selection, whereas
**None** explicitly sets it. Up to 32 fallback routes can be edited; removing all
of them restores the default of no fallbacks. An ambiguous model name or alias
cannot be selected. A provider discovered at start can supply selectable models
only if that provider is already used by the saved primary or fallback chain.
Provider setup, credentials, tool policies, workspace and storage roots,
channels, memory, and native model switching are not part of this editor.

**Review changes** checks the full candidate's built-in configuration and shows
what would change. It does not write the file, contact a model, or load plugin
factories. Plugin declarations stay unchanged and are checked at the next
start. **Save only** makes a guarded edit to the agent's config file; formatting
may change and required ignore rules may be added. If the file changed or the
review expired, refresh and review again. If Save wasn't confirmed, refresh and
compare the current file instead of trying the same write again.

Edits stay in memory while navigating Settings for the same agent or while it
reconnects. Closing Settings or switching agents asks before discarding unsent
edits. An unconfirmed write remains available for inspection when you return to
that agent's Settings. Reloading uses the browser's unsaved-changes warning for
both. Save only takes effect after a separate restart or owner-controlled
start. For a verified macOS LaunchAgent, a managed Console also offers **Save
& restart** with the same single confirmation. Capabilities and **Restart &
status** show the saved file, restart acknowledgement, and whether the replacement
loaded that exact saved revision. Work in progress is interrupted. If the Console
can verify the worker is down and that its recovery fences still match, a new
**Undo & restart** confirmation restores the prior file and requests one start.
Neither action is replayed automatically. **Undo…** on a healthy worker restores the exact prior config bytes from
the single shared backup, if the file and backup still match. It does not roll
back credentials, conversation data, or agent activity.

In **Channels & automation**, Telegram and Slack have separate controls for On,
allowed chats or channels, and message handling. Choose **All chats** or **All
channels** explicitly; the limited list stays saved. An empty list never admits
anyone, and a Telegram topic never admits its chat. In Slack, **Default channel**
moves that channel to the front of the list for source-less shortcuts. A Review
names changes in access and destinations without calling either service. Save only
leaves running adapters, notification candidates and send tools on their loaded
settings. Telegram’s API server and voice transcription stay terminal-managed.

Token fields are write-only. The Telegram and Slack key rows only store or rotate
tokens; use the separate On setting and Review to enable or disable a channel.
Slack requires both durable tokens before it can turn on. A key seen only in the
running environment is not proof of durable setup. A channel can be turned off
without deleting its keys. An interrupted token write blocks restart and offers
**Finish setup** or **Keep disabled** without writing tokens again. The owner
terminal can also reconcile the change with `mono-agent reconcile-credentials`.

**Webhook** and **OpenAI-compatible API** have separate listener settings. New
addresses must be numeric. Use **This machine only** for loopback (a bearer is
optional), or choose **Other address**. Connections from other machines require
explicit permission and a bearer. Enabling or widening access from the Console
requires a verified durable bearer. Startup still accepts a bearer from the
process environment; **This run only** warns that the next start needs it again.
Port **Automatic**
chooses a port on each start; only **In effect** shows the actual address, port
and bearer requirement for the running listener, not a Preview or draft.
Review, Save and Undo do not look up names or try ports. Settings apply on next
start; a refused listener does not stop the rest of the agent. The API model
name is what clients see, not a model route.

**Endpoints**, inside the Webhook node, edits the `webhook.endpoints` list with
the same row list as Scheduled jobs. Every row carries its source: **CONFIG**
rows open and are edited here; **FOLDER**, **ENVIRONMENT** and **LEGACY** rows
are locked and show only the name, file, path and answer mode, never a prompt.
While nothing defines an endpoint, the listener's own `/webhook/invoke` shows as
one locked **BUILT IN** row: "Used while no endpoint is defined. Adding one
replaces it." When `MONO_AGENT_WEBHOOK_ENDPOINTS_JSON` sets the next managed
start's list, config rows are kept but marked not used and are read-only; while
the older single-endpoint `webhook.path`, `prompt`, `notify`,
`notifyConversationId`, `model` or `effort` fields (or their environment values)
are in effect, they appear as one **LEGACY** row and new list rows are refused.
The console never writes an empty list: removing the last row unsets
`webhook.endpoints`, says that the built-in endpoint returns, and is refused if
that would bring the older single-endpoint fields back. Inside an endpoint:
**Endpoint** (the name, fixed once saved; an endpoint saved without a name keeps
the one its path gives it), **Accepting requests**, **Path**, **Answer** (the
listener default, **While the caller waits** or **Later**), **Prompt**, **Send
the result to**, **Model** and **Advanced** (**Longest run**; empty uses the
listener's, zero disables the run limit). New and edited paths are literal segments of letters, digits, dots,
hyphens, underscores and tildes, with no trailing slash. A saved route pattern
(`:id`, `*rest`, `{…}`) is kept as written and locked. Names, and paths compared
as the listener routes requests (case-folded, trailing slash ignored), must be
unique across config, folder, environment and older endpoints, even disabled
ones, for each start; a new path is also refused when a loaded pattern may reach
it (the listener's own route matcher is asked whether the pattern accepts the
path or its trailing-slash form, so an optional group such as `/hooks/{:id}`
blocks `/hooks`, and a pattern it cannot read blocks every new path) or when a
request-status route (`<folder>/requests/<id>`) may. Two
saved paths that differ only in case still load and never block an unrelated
edit. Sources are read for the next managed start and, when this shell's
endpoint values (the list, `MONO_AGENT_WEBHOOK_DIR` or the older fields) differ,
for a start from this shell, with the same **This run only** marking, Endpoints
count and refusals naming the start as Scheduled jobs. When one start loads the
built-in endpoint and the other loads its own endpoints, the count reads
"Endpoints 1 · this run loads 1 other instead" and the **BUILT IN** row names the
start that uses it. Settings the console does
not know on an endpoint row are kept; an edit that would drop one is refused.
Model and effort are checked against the model the endpoint will use, including
after a change of the primary model. **Send the result to** offers **Off**, each
chat or channel the running agent may message, and **New web conversation**;
**Inherited** appears only while it is the saved value, and sends to the
request's own conversation when it can, otherwise to the only chat the agent may
message. Review names endpoints that start accepting requests, path, answer,
destination and model changes, the number of accepting endpoints, and when the
built-in endpoint stops or starts accepting requests; a change of the listener's
default answer is named on every endpoint that inherits it. Effects count only
endpoints that accept requests on a listener that is on, and the removal and
environment notes say so while the listener is off. Nothing is sent, and no
listener is opened, to check them.

**Jobs folder** and **Endpoints folder**, below the respective row lists,
change `cron.dir` and `webhook.dir`. Use an existing folder relative to the
agent folder; clear the field to use `cron/` or `webhook/` again. The console
never creates a folder or edits its Markdown. A durable environment override
locks the config field; a differing binding from this shell is marked **This
run only**. Oversized inventories are locked, not shortened. A previously
saved absolute or escaping spelling is kept as written and may be replaced
or cleared rather than edited in place.

Review checks the folders for the next managed start and, when trigger
inputs differ, a start from this shell. It names the start if the folder
cannot be trusted, a job ID or endpoint name is duplicated, or a new
endpoint path can reach the same requests as another route. A folder job's
check before running is disclosed without showing or running its command.
Save, Undo and offline recovery check both the previous and proposed folder
proofs again. Neither Review nor recovery opens a listener. The folder group
requires `X-Mono-Agent-Settings-Trigger-Folders: 1`; older consoles keep the
existing row editors and see a generic disclosure for folder changes on Undo.

**Scheduled jobs** edits the `cron.jobs` list. Every row carries its source:
**CONFIG** rows open and are edited here; **FOLDER**, **ENVIRONMENT** and
**LEGACY** rows are locked and show only the job ID, file and schedule, never a
prompt or a command. When `MONO_AGENT_CRON_JOBS_JSON` sets the next managed
start's list, config rows are kept but marked not used and are read-only. When
only a start from this shell has that list, the config rows stay normal and
editable, and the shell's list is shown **This run only**. Sources are read for two
starts: the next managed start, which reads only the saved dotenv and the
operational allowlist (never values this process inherited), and, when its
Cron values differ, a start from this shell, where this process's own values
win. Each start's winning list and folder are shown; those only this shell
uses are marked **This run only** (a folder both starts load is one folder,
however each names it); the Jobs count is what the next managed
start loads, including a config list too long to edit here, with "· N more in
this run only" beside it. Both figures are the saved jobs each start's own
loader accepts; a drafted job counts once saved. When a total can't be verified
(an unreadable saved environment, list or folder, a list that start's loader
would refuse, a folder that changed while it was read, or a job the console
doesn't list), no number is shown. The run-only figure is also left out when
this shell loads a list not marked This run only (a blank override of the saved
environment list falls through to the config list). Every edit, and a
change of the primary model, is fully validated for each distinct start, and
one either would reject is refused, naming that start and why: too many jobs
with its folder's jobs added, two jobs sharing an ID, a job its loader rejects,
or a folder that fails its trust check. A new primary model is checked against
the effort each inheriting job keeps, for every job either start loads. While the older single-job
`cron.*` fields are in effect, they appear as one **LEGACY** row and new list
rows are refused until the job is moved into the list in the agent folder. The
console never writes an empty list: removing the last row unsets `cron.jobs`,
and is refused if that would bring the older single-job fields back. Job IDs are
fixed once saved (remove and add to rename), and duplicates are refused even on
disabled rows or against folder and environment jobs. Schedules are five fields
and a time zone as typed. A model or effort change is checked against the
model the job will use, including the agent's own model. Settings the console
does not know on a job row are kept, compared as they are; any edit that would
drop one, including removing the job or the whole list, is refused and names the
setting. **Check before running** shows only whether a check
exists; its command stays in the agent folder. **Send the result to** offers
**Off**, each chat or channel the running agent may message, and **New web
conversation**; **Inherited** appears only while it is the saved value, with
what it resolves to when exactly one destination exists. Nothing is sent to
test a destination. A job paused or resumed from **Automations** shows that
state next to the configured value; settings never resume, clear or prune
Automations state, and **Pause state unknown** is never treated as proof: Review
then counts jobs set to run, says a job with a check may run, and describes
schedule, destination and model changes as what a job is set to do. Review names up
to three jobs' schedule, model and destination changes each, before and after,
with the rest counted; the enabled-job count; a pause or resume an added job ID
picks up; and a pause that stays recorded for a removed ID. A destination must
be allowed by the chats or channels the saved settings and this review allow,
even when the review leaves that list alone; one the same review removes names
both rows. If
Automations pauses or resumes a job between Review and Save, Save is refused
with that reason and the page refreshes the state, keeping your edits. The
config and its backup are checked again after that last read, so a terminal
edit made meanwhile is never overwritten. The Automations writer is not
coordinated with Save: a pause it sets between that read and the file
replacement is a race with no timing bound, and is shown at the next read. **Run now and pause** keeps its guided action; run now, pause and history
stay in Automations. The group is served only to consoles that send
`X-Mono-Agent-Settings-Cron: 1` (any other value counts as an older console); older consoles keep their earlier groups and
see Cron changes in Undo as settings this page does not show.

The Webhook and OpenAI-compatible **Client bearer** rows only store or rotate
the bearer; they never enable a listener. Restart is held while a bearer write
is unconfirmed. Managed `mono-agent start` is also held if the service is running,
is loaded even without a running worker, or its state cannot be confirmed.
Reconcile the bearer or run `mono-agent stop` first to unload the service. On a
cold start, only that listener’s non-loopback bind is refused; the rest of the
agent can start. Verify the selected dotenv before
reconciling; do not resend an unconfirmed credential automatically.

The OpenAI-compatible channel’s write-only **client bearer** remains separate
from model-provider sign-in. Embedded hosts without a reloadable `dotenvPath`
report credential entry unavailable. Shell-shadowed values are terminal-managed.
A2A credential setup stays in the owner terminal; Console reads never load its
plugin to check prerequisites. Embeddings require an
existing valid Journal/BuJo managed root; Save never creates or migrates it.
Existing custom `apiKeyEnv` references are preserved, with selected-action defaults
`MONO_AGENT_MEMORY_EMBEDDINGS_API_KEY`, shared `PARALLEL_API_KEY`, and `OLLAMA_API_KEY`.
All `MONO_AGENT_*` names except the selected credential’s own default are
reserved; operational, allowlist and other credential destinations are refused. Local/keyless
embeddings stay unchanged. Parallel stays anonymous without an explicit Save.
Ollama entry is offered only for the exact `https://ollama.com` origin, not local,
custom or lookalike servers. Web tools must already select the provider and allow
the corresponding tool; Save changes neither selection nor allow/deny rules.

Status exposes only set/not-set, not values or lengths. Fields clear before
request dispatch, on failure and on navigation; no credentials enter web storage,
conversation history or retry queues. Browser/request memory still necessarily
exists. A confirmed dotenv save with a failed config write shows **Saved; config
pending** and offers **Retry configuration only**, without re-entering credentials.
When Capabilities loads a pending status from the agent, the row and its group
show **Needs attention**. The Settings directory gets this badge only after
Capabilities has loaded the status during that visit. This is not a restart prompt.
An uncertain dotenv outcome is different: inspect actual status and durable files
before another explicit replacement; there is no automatic replay. The warning
survives generation-driven card remounts. An explicit status refresh adds current
set/not-set presence with a dismissible uncertainty note; presence cannot identify
which value was saved. Fields are limited to 4096 UTF-8 bytes before dispatch
and on the server. Reload reads
actual saved config and credential presence, not inferred pending intent.
Use the existing Restart confirmation when available; foreground saves apply only
at the next owner-controlled start. A failed restart never rolls back the save.

Enable first previews only owned fields and the expected config version. Review
and **Confirm Save** (or Cancel). Saves normalize JSON formatting to two-space
indentation, except Undo: the confirm panel says it restores the exact prior
file, including its formatting. The agent reconstructs and validates the candidate, rejects duplicate
keys, environment shadowing and stale process/config versions, preserves unrelated
fields, and saves its durable config—not a managed worker's frozen startup copy.
It keeps one owner-only `<config>.bak` backup slot containing exact prior bytes
(base64) and the intended result hash. This backup can contain existing inline
secrets: do not share or commit it. Unsafe backup destinations are refused.
Safety ignore rules can remain after a refused Save; no config is published
until validation passes. Each new Save replaces that single slot; it is not a
multi-version history. When Git is available in a repository, tracked backups
are refused and effective ignore rules are checked. Without Git or outside a
repository, the Git check is skipped; files remain owner-only (0600), with local
ignore rules. Verify backup tracking before later committing the agent folder.

Ignore protection is installed before lock/staging directories exist, including
for legacy official writers; writable-by-other-accounts ignore files are refused.
Official writes queue within one process. Across processes they use an atomic
try-lock, recover provably dead owners (PID plus start identity), and wait up to
1.5 seconds for a live holder before reporting a conflict. A live lock is
published with complete owner metadata; abandoned empty locks can be removed
safely. Unverifiable or malformed ownership is never guessed away and may need
owner-terminal inspection. Identity and bytes are rechecked immediately before
rename, but editors that ignore the lock can still race that final check. This
is not an atomic compare-and-swap against manual edits; the `.bak` envelope holds
the prior bytes for owner-controlled recovery. A refused save rolls its `.bak`
slot back only while the slot is still the file it wrote (same identity and
bytes), rechecked after the restore copy is staged and immediately before the
slot is replaced or deleted; a slot another writer changed is left as found and
logged. A terminal write between that final recheck and the rename or delete is
a remaining race with no timing guarantee. There is no operation journal,
arbitrary patch/path/command input or terminal Enable command.

A **Configuration recovery** panel offers one-level **Undo last console save…**
when a console save is on record. Undo restores the exact prior file, including
its formatting, only while the saved configuration still hashes to the backup's
recorded intended result; any later manual edit refuses Undo with a stale warning
instead of guessing. Undo runs through the same guarded writer, preview, and Restart flow, then
consumes the slot, so an Undo is never itself undoable and a second Undo is
refused. A save that fails before publishing leaves no slot for bytes no file
ever had; a failed Undo publishes nothing and stays retryable. It never deletes dotenv credentials or memory data: after Undo,
credential cards may still show set. The panel stays hidden while no console
save is available. A candidate the current validators reject is reported
as invalid, not offered, with guidance to run `mono-agent validate`.

Memory Lite is offered only when memory is unconfigured and the standard root is
absent/empty or verified Lite; already-configured Lite is a no-op. No memory data
is migrated or deleted. Cron controls only saves
`cron.operatorActions.enabled: true` when valid jobs already exist; it never enables jobs or schedules. Subagent
delegation sets `subagents.enabled: true` and appends `Agent` only to a
restrictive explicit `tools.allowedTools` list; an omitted or `"*"` policy is
left alone, and deny rules and profiles are never removed. It refuses when the
policy denies Agent or when no `subagents` block is configured; zero definitions
still allow general-purpose delegation. On agents that offer **Settings →
Subagents**, the action is in that page's summary and the **Subagents** row in
**Delegation & background** links there. On earlier agents, that row hosts the
action, separate from **Tools & web**. Tools, webhook and other rows remain read-only except for
the credential fields described above.

**Saved** is not **Active**. Managed agents reuse the existing Restart confirmation
and durable tracking; activation needs a fresh startup's loaded-state evidence.
Foreground/embedded agents show **Saved; applies on next start** and require an
owner-controlled stop/start. A console save stays on record in the Capabilities
recovery panel, which offers Undo while the save fence holds. Restart failure leaves saved settings intact; there
is no automatic rollback. On conflict, refresh and review a new preview. An
uncertain transport outcome means a save may have completed and requires
inspection before retrying. A preview failure means nothing was saved. After an
observed new start without activation, the card says saved but not active; it
does not keep promising the next start.

Status comes from the agent's read-only `validateMonoAgentFolder` checks with
`allowFilesystemWrites: false`, `liveness: false` and `subprocessProbes: false`,
not browser-side guesses.
Read-only capability status never initiates provider/network/subprocess liveness probes.
**Checks passed** means local configuration checks passed, not live readiness: embedding/model,
browser/provider connectivity, computer-use executables and native sandbox
availability/enforcement are explicitly not probed here. Run
`mono-agent validate` in the owner terminal for live checks. Successful and
sanitized failed reads are cached for five seconds; concurrent requests coalesce. It labels loaded managed startup snapshots separately
from durable input paths, with the process's current environment, not a live
reload. A loaded-snapshot report does not observe later durable edits. Durable edits may require restart and
`.env` edits require a new process. Missing checks never mean ready. Readiness
is not proof that a channel delivered a message; external MCP servers are not
connected by validation. Optional host-preflight evidence is shown only if the
agent supplies it. Older agents show an unsupported-version explanation; offline
or failed reads do not masquerade as a disabled feature.

Successful guided init can offer this console handoff, default **Not now**,
only after its existing route/config checks. The no-login/network warning
precedes consent. macOS follows managed-agent readiness; Linux still needs
manual agent start and offers managed console only with a user manager; other
platforms use foreground. An existing verified console is reused for either launch choice; none is restarted
or rebound. Reuse explicitly warns about listeners bound beyond loopback or
recorded Tailscale routes, naming the listener/route; SSH forwarding hints are
shown for loopback and wildcard binds, targeting loopback. Enter, Ctrl-D and EOF
at the consent prompt all mean
Not now. Browser
opening waits for console health; SSH/headless/open failures print a URL and
private forwarding instructions. Identity-qualified links wait for that agent's
discovery rather than selecting another. Flag/non-TTY scaffolding is unchanged.

## Restart one agent

The selected agent's settings include **Restart agent** when the agent supports
it. An agent may also call `ProposeRestart` on a supported web-console turn;
that adds a card below its answer, but **never restarts the agent**. The operator
must select Restart, read the interruption warning, and confirm. The displayed
running-conversation count is approximate and advisory, not a guarantee that
new work cannot begin. Cards from an older process, unsupported agents, and
offline agents remain readable but cannot request a restart. The settings and
reply cards use the same confirmation and progress flow.

Progress uses the segmented steps of **Save & restart**: **Request → Restart →
Reconnect**. A step fills only on evidence (the console took the request, then
the agent accepted it); an unconfirmed acceptance reads **Restart not
confirmed**, and Reconnect never fills — the result says how it ended. The web service stores
the operation before contacting the agent and keeps status across browser reloads.
An adapter acceptance means only that shutdown was committed; **success** needs
that same discovered source id to return as a *different process* and answer a
ready `/v1/info` probe. A `degraded` discovery status still counts as ready
when that info probe answered (for example, a stale heartbeat does not undo
operator readiness). A definite refusal is **failure** with a short reason. Changed approved
launchd inputs or invalid systemd startup inputs refuse **before** stopping the
old agent; run `mono-agent validate` and then `mono-agent restart` from its
folder to apply changes. If inputs race after launchd acceptance, `mono-agent
status` retains a snapshot-refusal failure until approved startup or explicit
stop. When the agent's pinned runtime no longer matches it, is missing or
fails its checks, Restart is refused before stopping anything and the old
agent keeps serving; retrying from the console won't repair it. Restart it
from a terminal with the CLI that controls it, as described in
[recovering services pinned to a replaced runtime](./cli-reference.md#recovering-services-pinned-to-a-replaced-runtime).
A dropped reply, unknown acceptance, or no confirmed ready replacement within
two minutes is **not confirmed**; observing a new process after a lost reply is
not proof that this request caused it. The browser cannot infer success from
connection changes. Restarting does not purge saved conversations, memory or
sessions; it interrupts running turns and stops process jobs and monitors, loses
warm process-local sessions, and may delay notifications until the new worker is
ready. Durable history and persistent subagent state remain available after
recovery; an interrupted turn does not resume itself. A second externally sent
`SIGTERM` while the worker is stopping for an accepted restart takes the OS
signal's default action: the console cannot turn an external forced stop into
a confirmed successful restart.

Only a supervised launchd/systemd worker with
a verifiably loaded relaunch policy advertises `capabilities.restart.supported`.
Plain foreground/embedded, stopped, or unverifiable agents refuse.
When discovery confirms that an agent process generation changed, a dispatched
web parent turn left running or failed by a lost connection gets one durable
conversation notice. The original turn is never replayed. The conversation then waits for the user, with no automatic agent turn or
model call. The next explicit user turn receives advisory context once: the
old turn was not replayed, background jobs and subagents need inspection before
reliance, interrupted questions should not be re-asked, and unconfirmed live
inputs were not replayed. The notice does not assert child outcomes. Explicit user cancellations and older turns without a persisted
process-generation marker are not classified retrospectively. Independent background-job completion delivery is unchanged; an ambiguous
dispatch or steer is never automatically replayed. Accepted
supervised restarts briefly drain running background jobs before cancellation,
under a single shutdown-wide ten-second forced-exit bound; unresolved work is
reconciled by the next process generation.

The agent's `POST {basePath}/v1/restart` is keyless; the web console
proxies `POST /api/v1/agents/:id/restart` or a persisted reply-part click to the
selected source, and browsers poll the web-owned operation. `ProposeRestart`
carries **no restart authority** or target. This adds **no human login**:
restart uses the same trusted console network/OS boundary and exact-origin
checks as existing console mutations. It is not an authenticated-human-only feature. Keep untrusted
proxies and browsers off the console listener.

## Provider authentication

Use the agent picker in **Settings → Agent** to inspect another discovered agent
without changing the Dashboard or the open conversation. The selected settings
agent stays in view until you choose another or close Settings. If the agent
leaves discovery, its page stays open and shows an explicit unavailable state
instead of switching to another agent.

Open **Settings → Agent → Providers** to manage provider access. On desktop
the directory stays beside the selected page; on mobile, Back returns to the
directory after opening a page from it. Pin remains beside the agent identity.

On agents that support editing provider definitions, choose **Add provider**
here or in **Capabilities → Provider definitions**. Choose a [provider preset](/runtime/providers/)
or **Custom endpoint**, then review the change. Save and restart before signing
in or selecting the provider’s models. Detection, sign-in and restart are
separate: choosing a preset only changes the draft.

Search the command palette for “sign in”, “quota history”, “restart”, “build”,
“theme”, or “updates” to open the corresponding settings page. A settings command
opens a page; it does not restart an agent, sign in, or check for updates.
Directory badges report known issues or unsaved edits, not a live health check.
For example, **Sign-in required** indicates confirmed missing credentials.
Confirmed expiry without a refresh credential or a recent authentication
rejection can show **Needs attention**; unverified status alone does not get a
badge. **Update available** requires a fresh upstream check. **Restart pending**
for an owned service can still appear when the last upstream check is stale.

### Subscription usage

Agents with the `providerUsage` v1 capability show subscription meters under
matching provider-auth rows, scoped to this agent’s enabled `providers`
declarations and effective model routes. A local endpoint that shadows a Pi
provider id does not show meters for that Pi subscription.
Credentials alone do not activate a provider. With Provider authentication support,
unmatched usage is not displayed, even while auth status is loading. Antigravity
is the exception: it signs in through its own CLI, so it always shows as a
usage-only card without an authentication button. Operators
advertising usage without authentication show their scoped snapshot as meter-only
cards without auth badges or controls:

| Provider | Core meters | Plan |
| --- | --- | --- |
| Claude (`anthropic`) | Session (5h), Weekly (7d), Fable when supplied | Not exposed by Pi; omitted |
| Codex (`openai-codex`) | Session (5h) and/or Weekly (7d), when supplied | Pro 5x, Pro 20x, Business Premium, or the provider's plan label |
| OpenCode Go (`opencode-go`) | Session, Weekly, Monthly | Go |
| GitHub Copilot (`github-copilot`) | Monthly Credits on paid plans; Chat and Completions on free plans | Safe provider plan label |
| Antigravity (`antigravity`) | Gemini · 5h, Gemini · Weekly, Claude & GPT · 5h, Claude & GPT · Weekly, when reported | Not reported; omitted |

Antigravity appears only while enabled subagents approve at least one
Antigravity CLI model. Its quota comes from the CLI's own `agy usage --json`
report. The agent runs it on demand with the same executable check, minimal
environment, sandbox and owned process group as model discovery, and stops the
CLI after 8 seconds. A usage request waits at most 10 seconds for Antigravity;
past that it gets **Usage unavailable** (timeout) beside every other provider,
while the read continues and a later request shows its result.
Ordinary reads reuse a successful result for five minutes. **Refresh usage**
bypasses that freshness but not the five-minute backoff after a failure.
mono-agent passes no telemetry flag and neither changes, requires nor verifies
a telemetry preference; the general `settings.json` sanity check still applies.
No credential file is read. Used percent is `1 − remaining_fraction`. A reset
time appears only when the CLI reports it as an explicitly zoned timestamp;
without one there is no countdown or pace. A failed, timed-out, oversized or
unrecognised report shows **Usage unavailable**, never 0 %. After a prior
success the last-good windows stay visible, marked stale, beside that error;
without one there are no windows. Antigravity quota appears only in its own
card: a custom endpoint that reuses the `antigravity` id keeps its own row and
never shows this quota. Antigravity has no quota history. Upgrade the console together with the
agent: an older console rejects a snapshot that contains Antigravity.

Numbers are vendor-reported percent used, clamped to 0–100, not estimates from
session costs. A sole weekly Codex limit stays Weekly even when it occupies the
primary slot. Reset countdowns include an absolute time on hover; vendor reset
timestamps are authoritative (the nominal monthly period is 30 days). Windows
burning ahead of pace append one fragment to the countdown line —
`Resets in 3d 21h · empty 3d 18h early` in amber when ahead, red when
unsustainable (1.5x pace or more) — with the full local run-out time and pace
on hover; on-track windows add nothing. How early the run-out lands is the
decision, so the absolute instant stays on hover rather than in the meter.
Windows clearly under pace instead append `· 45% unused` in muted type (at
least 5 % unused, never a warning). Every projected
bar also carries an on-track dot at the elapsed share of the window — inside
the bar, in the meter's accent family, flipping to the surface colour where the
fill has already passed it — and a
one-decimal pace chip beside the percentage (`1.2×`, tier-coloured when ahead,
muted otherwise, withheld while confidence is low); the meter's accessible name
states the elapsed share and pace so the comparison is not visual-only. The
projection is a constant-rate extrapolation anchored at
the measurement fetch, so stale **Last known usage** meters keep their original
lead unchanged as wall-clock advances. The state is also
carried in the meter's accessible name, never colour alone. No Spark,
Codex credits, Sonnet, extra-usage, organization billing or cost meters are included. Unsupported providers
and absent/unusable credentials add no placeholders. Successfully mapped usage
reads using the agent’s Pi credential provide weaker **Credential OK** evidence,
not live inference verification. Copilot local fallback credentials never add
authentication evidence for the agent.

The agent shares one five-minute in-memory cache between console reads and the
[ProviderUsage tool](/tools/mcp/#providerusage-subscription-quota). Opening the
sheet loads usage independently of auth status; it polls while open and stops
on close or agent switch. Expired data is shown as **Last known usage** during a
coalesced refresh. Failures show **Usage unavailable** with a short safe reason,
retaining last-good meters. Rate limits honor `Retry-After`; rejected Claude/Codex
OAuth credentials from Pi get one refresh through the existing resolver and one retry.
Copilot quota rejection gets one request, no OAuth refresh or retry, and the same
five-minute failure fence for Pi OAuth, Pi API keys and local tokens.
Claude rejection includes a re-login hint (usage requires `user:profile` scope);
an OpenCode entitlement rejection means no Go subscription, not a bad key.

**Refresh usage**, the compact text button beside **Check access**, explicitly
reads subscription limits without running inference. Both provider actions use
compact 10px labels at the sheet’s 28px control height, with one shared explanation. It is available only when
the agent advertises manual refresh support. While pending it spins and disables
conflicting authentication/check actions. It bypasses a successful cache's
five-minute freshness and awaits the shared fetch, but never bypasses error
backoff or `Retry-After`. Existing in-flight reads are coalesced, not duplicated.
Failures keep last-good meters and their actual fetch time; partial or suppressed
updates are not reported as a successful refresh of every row. Successful usage
refresh with a Pi credential earns only **Credential OK**, unlike the model request
made by **Check access**; local Copilot usage earns no auth badge.

Manual intent uses `POST` to the same usage paths with `/refresh` appended, an
empty JSON object, and an optional exact `provider` query filter. Discovery adds
`refresh: true` to `capabilities.providerUsage: {version: 1}`; older agents keep
ordinary cached reads and do not expose a misleading refresh control. A manual
request to an unsupported agent fails explicitly rather than returning cached
data as a successful refresh.

The independent read routes are agent `${basePath}/v1/provider-usage` and console
`/api/v1/agents/:id/provider-usage`, with an optional exact `provider` filter.
They are no-store, use the existing owner/operator and same-origin protections,
and return `mono-agent.provider-usage.v1`. Usage failures never block the auth
rows. The web server never reads credentials; vendor identifiers and secrets
are dropped on the agent host before transport. Successful retained fetches also enter the agent-owned quota history below;
no quota purchase/reset endpoint is called.

### Usage analytics

Open **Settings → Agent → Usage analytics**. **View usage history** on Providers
and **View history** in the context popover also open this page. From analytics,
**Manage provider access** returns to Providers for the same Settings agent. `?agent=<source-id>&settings=usage` is the existing settings handoff
shape. Opening analytics reads local history and retained console accounting;
it does not mount the live quota polling owner or add vendor checks. **Refresh
analytics** re-reads those datasets. **Refresh usage** alone requests an explicit
vendor check through the existing refresh/backoff path. **Clear quota history**
requires confirmation and leaves conversation usage unchanged.

The screen offers 6h, 24h, 7d, 30d and 90d ranges. Each provider card shows one
plot per quota window on a shared time axis, with the latest checked percentage,
measured pace, and reported reset time. Dots mark actual checks, and an isolated
check also has a short tick. Solid lines join observations within a period;
dashed segments show estimated holds and drops to zero at resets, rises from the
start of the next observed period, and known long gaps within a period. Skipped
periods and resets without known timing leave gaps. Reset markers are deduplicated
per window; account boundaries break the line.

A long gap exceeds twice the typical interval or six hours, whichever is longer.
The typical interval is the median of at least three same-period gaps between
checks of the same account; fewer intervals use the six-hour floor. Compression
and reduction alone do not establish missing checks. Lines are not continuous
measurements. Empty, stale, storage-unavailable, and unsupported or offline
states remain separate. Historical quota stays agent/sign-in scoped as described
below; conversation spend covers retained conversations across sign-ins.

Token/cost bars stack by recorded model, with input, output, cache-read and
cache-write detail, known-spend/partial labels, and top conversations/projects.
Every chart has a keyboard-operable table alternative; dense quota observations
are paged, and wide data tables scroll within their own keyboard-focusable region.
Tokens for synchronous children remain in the inclusive parent model rather than
being counted twice; detached jobs are independent. Compaction retains its recorded
extraction model and included/extra precedence. Continuity upkeep is deduplicated
per operation over the full thread range before assigning buckets, anchored at
its first retained evidence in that range. Unknown prices are not free work.

`GET /api/v1/agents/:id/usage-analytics` accepts half-open `from`/`to` instant
bounds, `bucket=hour|day` and optional IANA `timeZone` (UTC default). The browser
sends its viewer zone. Hour boundaries stay UTC and labels are local; day
boundaries are actual viewer-local midnights, including 23/25-hour DST days. The
response echoes the effective boundary zone; partial first/last bucket bounds
are clamped to the requested range. Totals are independent of bucket
width/timezone for the same retained message scope. Time attribution is the
containing message's creation instant, including cumulative long-running job
observations, not a reconstructed per-request or job-lifetime clock.

The query includes archived, cron and background conversations of the selected
source, including silent retained assistant observations. Deleting conversations
removes their usage. Non-console runs and artifact summary prompt/reply text are
not imported; run summaries have different retention and starting-model attribution
and cannot reconcile this ledger. Unqualified legacy models have an explicit
unknown provider. At most 20 named models plus Other and 10 conversation/project
rankings are returned, without discarding counters from the total.

Project rankings show all retained member spend and a separately labelled
**Active-conversation basis**. That comparison uses the same per-conversation
ledger as project month figures: current non-archived members, each folded on its
own ledger with synchronous children inside their parent, each detached background
job once and upkeep deduplicated per conversation; a known lower bound shows as
unknown with its priced part. It equals the project-month figure for the same UTC
calendar-month range; it need not equal the broader analytics total, which also
includes archived members. Membership attribution is current.

Queries are indexed and memoized, bounded to 90 days (7 days hourly), 100,000
candidate messages, 64 MiB of message parts, a bounded read deadline and a 2 MiB
response. An over-budget range fails explicitly rather than displaying incomplete
top rankings; choose the shorter 6h range. No new config keys are needed.

Console quota history GET/DELETE use
`/api/v1/agents/:id/provider-usage/history`, with the same range/provider query
and empty clear body as the operator routes below. They are exact-origin,
no-store, capability-negotiated, current-generation proxies. The console never
opens agent credential/history files. Old/offline agents can still show the
console's retained token/cost dataset; quota history requires a supporting live
agent. Existing snapshot clients and cached consoles retain their old routes.

### Quota history

Quota history is sampled only when an existing real vendor usage fetch succeeds:
opening the existing usage surface, calling `ProviderUsage`, or explicitly
refreshing. Cache reads and failed/discarded requests do not record samples.
There is no background sampler. History reads do not fetch live usage. Persistence
uses a bounded serialized queue outside live-result publication; storage timeouts
never strand quota/tool reads. Shutdown has a short drain deadline and fences late
writes. A pending sample can be lost on interruption; history reports degradation
instead of changing vendor success/backoff. Opening an existing store also prunes
expired samples and account fingerprints before serving history. Failures
retain the last actual successful observation, not a synthetic zero; after a
restart the exact failed attempts are unknown.

The agent stores owner-private SQLite under `.mono-agent/provider-usage-v1/`,
separate from console conversation usage. Retention is 90 days, capped at 50,000
compressed sample rows, 64 auth-scope/provider partitions and a 128 MiB database
plus bounded rollback journal. Consecutive observations with unchanged usage in
the same period share a daily payload with the latest reset estimate. Reset
estimates within 5% of the period (up to ten minutes) count as the same reset;
when a reset is not reported, a drop in usage signals a new period. First/last
timestamps are actual checks, and gap/count metadata is not evidence of continuous
monitoring. Reductions retain first/last, extrema and reset/account boundaries.
Capacity truncation is explicit. Missing intervals are not zero usage.

History belongs to this agent and configured sign-in scope, not the rotating
access token. It remains readable for activated providers after sign-out.
“Quota history for this agent's sign-in. A marker shows where a different account
was detected.” Codex account id, Copilot device token/host and API key replacement
can detect a change through store-private HMAC fingerprints. Raw identifiers,
credentials and fingerprints never reach the browser. Anthropic has no stable
identifier in this credential interface, so re-login/account changes cannot be
detected there; its timeline remains continuous. The live cache's credential
race fence is unchanged, and a discarded fetch never writes history.

Supporting agents advertise `capabilities.providerUsage.history.version: 1`.
`GET ${basePath}/v1/provider-usage/history` requires `from`, `to`, `bucket` and
optionally `timeZone`/`provider`; the bounds are half-open instants, at most
90 days (7 days for hourly queries). Day reduction uses the validated IANA
viewer zone, default UTC; hourly boundaries stay UTC. The response echoes the
effective zone. Detected account markers are timestamps only, and lines must not
connect across them. `DELETE` on that path with `{}` clears activated providers'
history in this scope when `history.clear: true` is advertised. An in-flight
real fetch may legitimately create a fresh post-clear sample. Existing agents
without history keep their current snapshot routes unchanged.

Conversation/session reset does not clear quota history. For a damaged history
store, stop the agent before removing only `.mono-agent/provider-usage-v1/`, then
start it normally under owner control; there is no automatic destructive repair.
Storage errors affect history availability, not successful vendor quota or its
backoff. These percentages are not a console spend ledger or dollar conversion.

Copilot uses the agent’s Pi `github-copilot` credential. For OAuth, quota reads
send the underlying GitHub device-flow token in `credential.refresh`, never the
short-lived inference token in `credential.access`. Inference access expiry or
rotation and model catalog changes neither invoke the resolver nor invalidate
fresh or in-flight usage. The cache identity follows the GitHub token, normalized
host and credential source. Pi API keys are sent directly and never refreshed.
A missing/blank OAuth refresh token, malformed host marker or non-github.com
`enterpriseUrl` omits usage without local fallback. Pi's URL/domain normalization
must resolve to exact `github.com`; blank/absent markers mean github.com. No
enterprise quota endpoint is supported.

Only when no Pi Copilot credential exists does discovery try local
Copilot editor `~/.config/github-copilot/apps.json` (or older `hosts.json`), the
active github.com token in `~/.config/gh/hosts.yml`, then bounded noninteractive
`gh auth token --hostname github.com` for keychain retrieval. Only github.com
entries qualify. Files and helper output/time are bounded; no environment-token
fallback, browser cookies, prompts or credential-store writes are used. No new
configuration is required. Usage is available even if Copilot is not an inference
provider. Unusable Pi entries or unreadable Pi ownership never select a local
account. GitHub token/host/source changes fence cached and in-flight usage.

The read-only Copilot endpoint is `https://api.github.com/copilot_internal/user`.
Percent used is `100 - percent_remaining`, falling back to entitlement/remaining.
Unlimited and zero-entitlement buckets are omitted. Explicit token-based-billing
seats without per-seat percentages show only the plan; no organization discovery,
spend, personal Credits counts or Extra Usage are requested or projected.

### Authentication and live checks

For each current app-owned agent, **Settings → Agent → Providers** includes one compact
provider-authentication row for providers declared and enabled in `providers`, or
used by the agent's effective routes: primary, fallback, continuity upkeep,
agent-host memory, enabled subagents, and enabled static trigger routes. An enabled
provider declaration alone is enough; it does not add the provider to automatic
failover. A row says **OK**
only after a retained real inference request succeeds (`verified_by_live_request`).
**Credential OK** (`verified_by_account_request`) means the vendor accepted the
credential at its account/usage API; inference and model entitlement are not
proven. Static credential presence is **Not verified**. Unusable material and a
later credential rejection are
**Needs action**; keyless providers are **Not applicable**. Availability,
network, quota, and model-entitlement failures do not become false auth claims.
Usage reads in Settings, or a `ProviderUsage` tool call, feed
this passive evidence without extra vendor requests or spending inference quota.
A mapped success using the agent’s Pi credential records credential acceptance; a final authentication rejection
records **Needs action**. Entitlement, rate-limit, timeout, network, malformed
response and unavailable outcomes add no auth evidence. Account acceptance never
replaces live verification or clears an inference-availability warning.
The evidence is best-effort and process-local: a restart loses check sessions
and observations, and no provider-auth result is stored durably. Ordinary run
evidence is fenced at provider-execution start: any target-store mutation makes
already-running summaries and their failover attempts ineligible to verify or
reject the replacement credential, even if post-install cleanup later fails.
Usage fetches capture the same generation fence and publish evidence only if the
credential identity is still retained; a credential replacement clears its proof.

One **Authenticate** or **Re-authenticate** action starts a short-lived session on
the agent host. GitHub Copilot and OpenAI Codex show Pi's native device URL and
code while the headless host polls. Anthropic shows an authorization URL and a
field for the final localhost redirect URL or code because Pi 0.87.0 has no
Anthropic device-code flow. API-key providers such as OpenCode-Go use masked,
provider-owned prompts. There is no `--device-auth` CLI flag.
The neutral recovery action remains available at the sheet's compact button size whenever
the provider exposes a supported login method, even when the row says **OK**, **Credential OK**, or
**Not verified**. Starting another valid login cancels the current session and
begins again with a fresh session ID; a malformed or unavailable method leaves
the current prompt usable. Live checks are separate consented operations and
must be cancelled before authentication can start.

Cancelled prompts, progress, callback completions, and late provider results are
discarded. If the prior credential transaction has already entered atomic
promotion or cleanup, the replacement waits up to two seconds for it to finish
safely. A longer drain fails the fresh session with `replacement_timeout`
without starting another writer; retry after the prior transaction finishes.
An already-open provider page may still complete remotely, but its stale local
callback cannot update the replacement session or auth store. The console keeps
polling identical active snapshots; an expired retained session releases the
local running control, while transient status-read failures remain retryable.

**Check access** is one explicit section-level action for all provider rows already
displayed. It sends one tiny request to each provider's deterministically chosen
cheapest eligible model, with no fallback or alternate-model retry, and reports
partial results inline. A pass proves only that provider, credential, and model
worked at the check time. Missing or incomparable prices, including multiple
candidates when any price is unknown, make no request; a sole eligible candidate
with unknown price is the one documented exception. Opening or polling settings
never sends inference requests; subscription usage reads use the cached account API. Clicking **Check access** may consume quota or incur a
minimum charge, and Pi may refresh OAuth and atomically update the agent's auth
store. Checks run at most two providers concurrently, time out, can be cancelled,
and observe a one-minute cooldown.

Every browser proxy route requires the exact console origin. The addressed
agent's provider-auth routes are keyless. These are request
integrity and compatibility controls inside the trusted-network, single-user
posture above; they are not per-human owner/admin login.

A person or process that can reach the console inside that trusted network can
inspect provider status, start or cancel login sessions, read device codes and
authorization URLs, submit paste-back callbacks or API keys, and thereby bind or
replace a real provider credential in the agent's Pi auth store. That can switch
the account and billing identity the agent uses or disrupt its access. This is
accepted because network reachability is deliberately treated as owner-equivalent
authority; deployments that cannot make that assumption must not rely on the bind
alone — use the foreground `mono-agent web run --loopback`, or add an authenticated
network boundary before exposing the console.

Login/check sessions, URLs, codes, progress, prompts, and sanitized check results
live only in agent/webapp memory. Responses use `Cache-Control: private,
no-store`; closing the dialog or switching agents cancels active work. The web
service never reads or writes `providers.piAuthPath` and stores no session,
submitted value, raw provider output, or raw provider error in SQLite, threads,
browser storage, or run history. The host writes the Pi auth store only through
its owner-only locked transaction, including an OAuth refresh performed by an
explicit check. Codex CLI worker credentials in `~/.codex/auth.json` are outside
this feature.

## How the service is structured

| Layer | What it owns |
| --- | --- |
| Service | Agent discovery, thread/turn lifecycle, attachment admission, notification ingestion, and the upstream operator connection. |
| Managed lifecycle | Paired macOS worker and one-shot maintenance LaunchAgents; the foreground worker only requests a wake, while the helper alone owns stopped-writer log rotation and durable recovery. |
| SQLite store | Authoritative agents, pins, threads, messages, structured parts, revisions, turns, live-input fallback state, uploads, and notification idempotency. |
| `/api/v1` HTTP/SSE | Browser commands and projections, compressed and ETag-revalidated. A browser subscribes the conversation it has open to that conversation's message deltas; everything else arrives as a hint it revalidates conditionally, instead of owning the turn. |
| Assistant-ui PWA | Responsive thread/message/composer presentation, upload progress, response notifications, and browser-origin preferences. |
| Notification ingress | Owner-private loopback endpoint recorded under `~/.mono-agent/web/`; `deliverWebNotification` uses its bearer for one bounded cron/webhook delivery. |

The browser never talks directly to a running agent. It talks to this persistent
service, which keeps the operator stream alive through page reloads and maps
agent events into durable message parts. The PWA refreshes only what an event
actually invalidates: the conversation it has open is subscribed to that
conversation's own message deltas and applied in place, while every other change
arrives as a hint it answers with a conditional read. Multiple tabs still
converge on the same SQLite-backed state, but by asking what changed rather than
by reloading a projection each time anything did.

Server and webapp ship as one artifact. `packages/web` serves the bundle built
beside it, and `mono-agent web restart` re-stages both together, so the two
always upgrade in lockstep — a console build older than the bootstrap and delta
protocol described here cannot read this server. An installed PWA is the one
copy that can lag: its service worker stages a new build and takes it over only
at a moment that costs nothing (see [What the browser fetches](#what-the-browser-fetches)).

## What the browser fetches

This console is installed on phones and reached over cellular, so what it costs
to keep open is part of its contract.

**On the wire.** Every response over a kilobyte is brotli- or gzip-compressed by
negotiation, except the event stream and byte-exact binary bodies, which are
marked `no-transform`. Hashed `assets/*` bundles are
`public, max-age=31536000, immutable`. `index.html`, the service workers, and the
icons keep their names across builds, so they are `no-cache` and revalidate
cheaply against their ETag on every load. `/api` reads default to
`private, no-cache`, which makes an unchanged read a `304` rather than a second
copy of the same transcript. Upload and stored-image content, whose URLs are
content-addressed and can never change meaning, is
`private, max-age=31536000, immutable, no-transform`.

**Deltas rather than reloads.** `GET /api/v1/events?thread=<id>` subscribes that
SSE connection to one conversation, resolving a redirected thread id to the
canonical one every event carries. Its assistant messages then arrive as
`message.delta` frames — `append`, `set`, and `truncate` operations against a
per-message sequence number — so a streaming turn costs what it produced instead
of the whole message every time it grows. Other conversations on the same
connection, and connections that named none, get a `message.changed` hint at most
once per conversation per second; the subscribed conversation's own hints and
reconciliation hints are never throttled. `Last-Event-ID` is
deliberately ignored: a reconnect's `ready` event means resync, not replay. Any
sequence gap is repaired with `GET /api/v1/threads/:id/messages/:messageId`, and
the first `ready` also conditionally revalidates the selected conversation once
the mount snapshot establishes its selection. This closes the interval between
sampling that snapshot and registering the stream without reloading the whole
bootstrap. After a later gap the browser revalidates what it holds with
`If-None-Match`, marks
kept conversations stale, refreshes the Dashboard's lists only after a real drop, and never
reloads the bootstrap. Coming back from an iOS suspend — `visibilitychange`,
`pageshow`, or `online` — takes the same path. Up to eight conversations are held
in memory and merged by identity rather than replaced, so leaving one and coming
back keeps the history already paged in instead of buying it again.

**What is running, fleet-wide.** `GET /api/v1/threads/active` answers with every conversation whose foreground turn is running or that has a retained process job queued, starting or running, joined to the agents discovery currently reports. It has a fixed scope and a fixed cap — no source id, no archive shelf, no cursor — because a projection with a cursor invites a console to walk it on every event, which is the cost this listing exists to avoid. `threads` carries at most fifty, ordered `updated_at DESC, id DESC`; `total`, `truncated` and `runningCounts` (per discovered agent, zeroes included) are computed over the whole qualifying set, so a cap can never report a busy fleet as a quiet one. The same projection rides on `GET /api/v1/bootstrap` as `activeThreads`, from the same store snapshot the agent summaries and their `runningCount` are taken from. A running foreground turn's `runState` additionally carries a bounded `activity` — `toolCallCount`, `phase`, and `cumulativeUsd` when the run was priced — which is absent on terminal runs. `turn.changed` is emitted when that projection changes, never per text delta, and the browser answers any event that could have moved it with at most one re-read per second. A retained job card is only as current as the notification behind it, so the service re-asks each agent about the cards it still draws as nonterminal: on a reconnect or an agent process-generation change, and otherwise no more than once every fifteen minutes per agent. One sweep is bounded for the whole service, not per agent — at most four job reads in flight and at most fifty cards across the fleet, shared evenly between the agents that are due — and what a pass does not reach it takes next time, both the agents the budget ran out before and the cards behind the page it asked about. A terminal projection is applied exactly as its notification would have been; an agent that no longer knows the job retires the card as `interrupted` with `process_job_agent_restarted`; any other failure leaves the card untouched, because an agent this console could not reach has not said that the job ended.

**Shaped transcripts, full bodies on demand.** Transcripts are shaped where the
service projects them, not in the browser. Telemetry parts outside the console's
allowlist keep their position but lose their `data`. A tool call's arguments or
result, and a subagent's report, longer than 4,096 characters ship as a preview
marked truncated, with the full byte count and a digest of the body it was cut
from. Expanding the row fetches the whole part from
`GET /api/v1/threads/:id/messages/:messageId/tool-calls/:toolCallId`; a restored
body is kept only when it matches that digest, so a repair can never re-attach
the wrong bytes to a device-restored transcript. `structuredResult` and `AskUser`
payloads are never shaped, and `?full=1` on a transcript read turns the whole
diet off for that one request.

**Data mode.** Open **Settings → This browser → Data & cache** to choose Auto,
Lean, or Full, or cycle the same preference from the Dashboard footer. Both
show session data and the recent rate, prefixed `~` (and spoken as “estimated”)
when any part is the console’s own estimate. The meter is neither persisted nor
sent anywhere. **Clear cache…** asks before removing device copies; it does not
remove server history or the open conversation. If the cache is inaccessible,
the page says copies may remain; use this site’s browser settings to clear
site data if a reload does not restore access. `Auto` reads the browser's Network
Information API and resolves to Lean on a metered or save-data link; where there
is no such API — Safari, and therefore every iPhone — it resolves to `Full`, and
a home-screen install is offered Lean once. In Lean, pictures and MCP App
documents load when you ask for them, delta paint is batched to one second, pages
are 25 conversations and 15 messages instead of 50 and 30, polls run at half
rate, and images are retained less aggressively (8 pictures, 8 MiB, 20 seconds
against Full's 24, 32 MiB, and 60 seconds). Polling pauses whenever the tab is
hidden and reads immediately when it returns. Both preferences are browser-local
(`mono-agent.web.data-mode` and `mono-agent.web.data-mode-suggested`), not
configuration.

**Staged updates.** The service worker precaches the console shell and is
registered in `prompt` mode, so a new build is downloaded and held rather than
applied on arrival. It takes over when the tab becomes visible with nothing
running in any conversation this tab holds and nothing unsent that a reload would
destroy — staged attachments, or composer text on a browser that refuses local
storage — or immediately when you choose **Reload now** on the notice. That notice
stays on screen until the build is applied or dismissed. Applying it reloads the
page, which is why a streaming turn is never interrupted by one. Ordinary composer
text is retained on the device (see [Unsent composer text](#unsent-composer-text))
and comes back after the reload, so it no longer holds a new build back.

An open console tab or installed PWA picks up a new build without a hard reload
or a cache clear. A browser checks the service worker on its own only when it
navigates, so an open page now also asks: when the event stream reconnects after
a drop (which is what a console restart looks like to it), when the tab comes
back to the foreground, and at once when a fresh server response names a
different console build. Routine checks run at most every 30 seconds, and each
is one conditional request for the small worker script. The build found is
staged and offered by the same notice and rules as above. After an update you
start from **Settings → Console → Updates** succeeds and replaces the console,
the new build is applied as soon as it is staged when nothing is running and
nothing unsent would be lost; otherwise the notice stays and the ordinary rules
apply. A browser without a service worker offers a plain reload when the
console build changes.

## Agents, threads, and turns

Conversations can carry agent-scoped tags with a name and palette color. Recent,
project-member and archived rows show up to three chips plus a remainder count.
The chat header keeps tags on their own horizontally scrolling line beneath the
title, with a tag button (Add tag when empty). Its menu toggles existing tags,
creates and assigns a new tag, and opens Edit tags for name, color, or deletion.
Deleting a tag keeps conversations. There is no tag page or dashboard tag filter.

An agent can own 50 tags and a conversation can carry 10. Tags can use default,
blue, purple, amber, rose, green, teal, or red. Tag changes are immediate, and
an admitted turn keeps its snapshot even when tags change mid-turn; the next
turn receives fresh tags as a compact context line. Stored messages remain
unchanged. Agents can manage the same tags through the existing
[Console project tools](/tools/mcp/#console-project-tools).

With `tools.conversationRead.enabled: true`, an agent answering a verified owner
web turn can look up prose in another ordinary chat it owns, including archived
chats, without opening the chat in the browser or marking it read. See
[reading another web conversation](/tools/mcp/#read-another-web-conversation).

One **Dashboard** carries all navigation: a fixed 340-pixel left column on desktop and the entrance screen at 900 pixels and below. Top to bottom it holds the console name and connection state, the selected agent with the notifications, agent-settings and new-conversation controls, a horizontally scrolling strip of auto-discovered trace sources showing their current health, conversation search, a **Running** section, a **Projects** section, the **Recent** listing, and a footer with the data-mode indicator and the archive shelf. There is no rail width to choose and no stored layout preference.

**Running** lists what the whole fleet has in flight — a foreground turn, or a queued, starting or running background job — grouped by agent, two cards per agent with the rest behind an inline `+N more` control. Selecting a card switches agent, archive shelf and conversation in one action, including for a conversation this browser has never loaded. The membership is the service's, from `GET /api/v1/threads/active`, described under [What the browser fetches](#what-the-browser-fetches): every discovered agent, both archive shelves, counted before it is capped. The count beside the label is the count of the whole qualifying set, so a capped section says `Showing 50 of 63` underneath rather than quietly reporting fifty, and the badge on an agent square is that agent's own count from the same answer.

Each card's status line says only what a turn's own transcript can support: `Working · 11 tool calls`, `Asking you a question` when a retained `AskUser` call is still running, and `· $2.44` when the runtime priced the run. Tool calls are not steps, and a delegation's own calls belong to its subagent group and are not counted. What is deliberately **not** shown: a provider-neutral step ordinal, any estimate of how much longer, token or context percentages, generic pending approvals, and nested subagent accounting. A turn that has not reported anything yet keeps a muted `Working…` rather than claiming `0 tool calls`.

When no live answer stands behind the section — the event stream has dropped, a read of the listing failed, or the console is drawing a cold start from the device — it says **last known** beside the count and falls back to the last listing it heard plus the conversations this tab is holding. An authoritative empty listing removes the section, and that removal is an answer: the fleet is idle because the service said so. An empty fallback is omitted too, but it proves nothing — it is simply not drawn, because an unlabelled empty Running from a console that cannot see the fleet is the one claim it will not make.

**Unread.** A Recent row carries a small dot, and an agent square a muted count, when a conversation has moved since **this device** last looked at it. It is device-local: the service has no idea what a person has read, and one account is a phone, a laptop and a tab left open on a second monitor. A conversation this browser has never seen is not unread — first sight records it — and the mark is cleared only while the conversation is on screen, which on a phone means the conversation screen rather than the Dashboard. Work in flight takes the agent square's badge; the unread count returns when the work ends. See [Local state and reset](#local-state-and-reset).

**Recent** is the selected agent's current archive shelf, and its head carries the list's two chips: **Chats** and **Automations**. Each row carries a glyph for what it is: an alert for a presented failure, cancellation or interruption, otherwise a clock for cron, an activity trace for a webhook, and a conversation glyph for everything else. Trouble takes the glyph, and the row's accessible name still says where the conversation came from. Searching replaces these rows with server-side results; the chips stay, and switching to Automations clears the query, which means something else there.

**Projects** are one agent's named containers of conversations, with a **+ New** action in the section head. Opening one replaces the Dashboard in the same slot with the project page: the agent label to walk back, the project name with its `N conversations · N running · $X this month` line (active member conversations and their background jobs, by message date in the UTC month; with unpriced work, or work priced only as a lower bound, it reads `$X+ this month`, the priced part as a floor, or `cost unknown this month` when nothing is priced), a context card, and the member conversations sorted by recent. The context is free text, prepended operator-facing and at dispatch time to every turn of every member conversation, so existing conversations pick it up on their next turn; it is never stored in a message or shown as part of one. The conversation header menu offers **Add to project…** and **Remove from project** (a member instead offers **Move to…**). Archiving a project hides its entry while keeping chats, membership, and injection; deleting one detaches its chats back to the agent, where they reappear immediately. There is no cross-agent membership and no URL for a project: the open project is transient console state.

Choose a default, blue, purple, amber, or rose tint in project settings. The chat
toolbar badge shows its effective project. Join, leave, and move requests during
an active turn show a pending hint and apply after it finishes; the last request
wins. Persisted faded markers show the actual transition boundary without
becoming model messages. Name/context edits affect subsequent turns; current
steering retains the turn's original context, including an original absence of
membership. Color updates are immediate. Delete waits for active members and
pending references; archive waits for pending destinations. Creating a project
from a chat uses the existing conversation menu flow.

The agent can also use [console project tools](../tools/mcp.md#console-project-tools)
during a writable interactive turn. Creating a conversation does not start it.

With [Telegram forum topics as projects](/channels/telegram/#forum-topics-as-projects),
each topic the agent's bot has seen appears here as a project named
`Chat › Topic`. Its page shows the topic as **Telegram · history not viewable
here** (its history stays in Telegram) with **Closed in Telegram** or
**Telegram topic gone** when that applies, and the Projects list prefixes it
with `Telegram ·`. Edit its context like any project; it reaches the next turn
in that topic. Web chats can join it as well. Deleting it detaches the topic
without touching Telegram, and the topic is not re-projected until someone
links it again. The console never creates, renames or deletes Telegram topics.


On narrow touch screens the console opens on the Dashboard. Tapping a row, a
Running card or the new-conversation control pushes the conversation over it;
the **Back to dashboard** control at the left edge of the conversation header,
a right swipe across the unoccupied chat surface, or Escape pops it. Message
content, controls, inputs, modal surfaces, and any native horizontal scroller —
the agent strip included — keep their normal touch behavior. The gesture
requires at least 64 pixels of clearly horizontal travel, so short drags and
ordinary vertical scrolling do not change navigation. Neither screen is modal;
the one not showing is hidden from assistive technology and out of the tab
order. Only a cron channel has an address of its own, so only a URL naming one
opens on the conversation. The Dashboard's gutters grow into the horizontal
safe area on notched devices.

Add or remove the selected agent from favorites with the star in the Agent group of Settings (behind the Dashboard header's gear) or the command palette's pin command. Pin state is persisted in the web service's SQLite settings rather than in browser storage, so favorites stay consistent when the same console is opened through localhost, a LAN address, or Tailscale. Pinned agents sort first and remain visible while offline.

Selecting an agent filters its conversations; each conversation is permanently bound to that source id so a label change or a different agent cannot inherit its history. The dashboard lists ordinary conversations under **Recent** and offers **Automations** as the list's second chip beside **Chats**, on desktop and on the phone's entrance screen; the chip swaps the rows in place, with no separate view to return from. Recent uses server-side scoped paging and search that excludes cron channels before limits and cursors are applied; webhook conversations remain ordinary conversations. The unscoped API default stays backward-compatible. Automations reads and searches the complete bounded agent-scoped cron overview instead, so configured jobs appear before their first run and independently of which conversation page is loaded. The shared search field changes meaning with the active chip and clears when the chip changes. Automations adds no project persistence, membership, folders, tags, or runtime context beyond the per-turn project envelope described above. Unpinned agents that remain discovered but are temporarily offline are hidden by default behind a subtle **Show N offline** control shared by the agent strip and the command palette. Pinned agents and the currently selected agent remain visible while that source is still discovered. When a successful discovery refresh omits a source, the console removes it from every picker and from the offline count regardless of its prior pin or selection. Its rows, conversations, and pin remain retained in SQLite and return if the same source id is discovered again. A discovery error only marks current sources offline; it is not treated as an authoritative removal. The offline filter resets to hidden on a full page load, and sending stays disabled until the exact source is reachable again. A pinned agent's square carries the same star the settings dialog pins with, so the order pinned agents sort into has a reason on it. A Recent row is marked as the open conversation only where that conversation is on screen — beside the list on desktop, and on a phone only once it has been pushed over the entrance screen — while the console's selection itself is unchanged.

Threads use the first prompt as their initial title and can be renamed. Active threads must be archived before deletion, and archived threads can be restored. The console permits one active turn per thread while different threads and agents can run concurrently.

Every turn tells the agent that it is in an interactive web console conversation and states the thread's conversation id, `web:<threadId>`, verbatim in its Session block. That id is the thread the person is already reading, not a route elsewhere, and it is disclosed so an agent can hand it to host-side tools and operator commands that bind background work to the thread — a process job, or a maintainer-style task record that must wake this exact conversation. Cron channels and other request-driven turns keep their existing wording and disclose nothing. See [Context assembly](/context/assembly/#session).

Cron jobs and webhook endpoints can explicitly target `notifyConversationId: "web:new"` with `notify: true`. Webhook results retain one assistant-only thread per delivery. Cron results instead fold into one durable, source-qualified channel per job, with the stable route `/agents/<sourceId>/cron/<jobId>`. Opening an Automations row uses that same route and chronological feed; loading the route directly selects the Automations chip. The list shows each overview job once with its id, cadence/timezone, enabled state, last or active run, and next run. A saved overview remains readable when the agent is offline or no longer advertises cron, but is visibly a snapshot and cannot supply actionable live state; truncated overviews disclose that removed historical jobs may be omitted. The chronological feed includes scheduled/manual admission, running, queued, succeeded, failed, cancelled, overlap-skipped, gate-skipped, and dropped states, plus artifact/session links when the agent reports them. The header opens collapsed on one line — schedule, state and next run — and expands to show schedule, timezone, state, last and next run, and health. It is a native disclosure, so its expanded state is exposed to assistive technology and driven from the keyboard by the browser, and nothing about it is persisted. The disclosure belongs to one agent's one job, so every cron channel opens collapsed, including a direct switch from one cron channel to another. It retains **Run now**, **Enable/Disable**, and the redacted **View config** surface; action controls use the existing authentication, opt-in, confirmation, idempotency, and capability gates and explain when they are unavailable. Configuration remains file/config-JSON owned, and the browser never computes next-run locally or treats stale state as actionable. The cron transcript itself remains read-only, so console interaction cannot occupy the cron job's own conversation and cause a scheduled firing to overlap.

Every terminal cron row offers **Reply**. It captures the exact persisted summary
or already-loaded detail and imports it into a separate normal conversation as
explicitly untrusted context without running a model. The console presents that
immutable snapshot as one compact card with run status and timing, Markdown
result text, optional failure and truncation notices, and an accessible
**Details** disclosure containing source metadata and the exact raw JSON. This is
read-time presentation: the two host-seeded stored rows and the agent-facing
context bytes are unchanged. A malformed, modified, non-v1, model-authored, or
multi-part lookalike stays ordinary text.

The console retains at most 500 visible and 500 suppressed run projections per cron job. Silent history does not consume the visible-message allowance. A bootstrap carries one page of one `(sourceId, archived)` bucket -- the one `?sourceId=` names, or the agent of the current conversation when it names none -- and answers with `threadsSourceId` and `threadsNextCursor` alongside it. That page and every thread page are bounded to 50 rows by default and 200 at most, message pages to 30 by default and 100 at most, and all older-page queries use opaque keyset cursors. Conversation search is bounded to 50 conversations per query. A selected thread outside the current window is fetched through redirect-resolving `GET /threads/:id` before a mutation instead of silently no-oping.

Configured cron channels may be archived but not deleted. If a job disappears from config, the channel becomes a `configured:false` historical tombstone; an archived tombstone may be deleted. Deletion retains a local suppression marker plus threadless notification-delivery receipts, so authoritative historical overviews and late or replayed deliveries cannot resurrect it. The marker clears only if that job id becomes configured again.

`web:new` is exact and explicit-only: other `web:*` values are rejected, and the web console never joins Telegram/Slack destination inference. Delivery uses an owner-private `~/.mono-agent/web/notify-ingress.json` record pointing to a bearer-authenticated ephemeral loopback endpoint. Duplicate event keys return the existing thread and conflicting reuse fails. If the web service is stopped or unavailable, the trigger makes one attempt bounded to five seconds and then skips delivery; there is no retry queue or outbox, and the cron/webhook result is unchanged.

The service, not the browser tab, owns the upstream operator connection. A browser disconnect or reload can therefore reconnect through the event stream while the turn continues. Brief event-stream reconnects do not raise the full reconnect banner; it appears after five seconds, while a browser-offline event is shown immediately. If the web service itself restarts, any turn that was still active is marked interrupted instead of being shown as permanently running.

During a turn the transcript shows streamed GitHub-Flavored Markdown, reasoning, tool calls and results, context-compaction lifecycle rows, user-facing errors, and the final outcome. Tables, task lists, strikethrough, autolinks, and footnotes render as real elements; a table wider than the transcript keeps its column alignment and scrolls horizontally inside its own keyboard-focusable region, and links to external sites open outside the console window. Raw HTML in a reply is never rendered. Other raw runtime, provider, and usage telemetry remains internal; measured token and cost data appears only through the context control. The composer exposes the selected agent's available model and effort controls. Copy, cancel, archive, unarchive, and steering a running turn are supported; edit/regenerate and browser-defined client tools are deliberately not enabled.

Use **Branch conversation** or **Branch from here** to start a separate chat
from a completed turn. The console requests an agent-written summary when
supported, otherwise a recent transcript. Expand **Summary in branch history**
to read the agent’s summary and see its size and short digest. This copy is
for you; it isn’t sent to the agent a second time. Older branches and agents
without private summary access show the receipt when available. If preparation
fails, retry, choose a recent transcript or start empty. If the result is
unknown, retry the same request first to check whether the context was
already saved. The agent can also
[create a branch and check its progress](/tools/mcp/#branch-a-web-conversation)
without opening it for you.

A branch the agent starts opens with the agent's message, marked **From the
agent in** and the parent's title. It renders as Markdown with every word left
on screen. Raw HTML stays text and line breaks are kept. Images, footnotes and
reference-style links, with their definitions, appear as their source, so
nothing is loaded or looked up, and a conversation reference stays the ID that
was written. A link's title follows the link, and whatever follows a code
fence labels its block. A table with cells beyond its header, or too large to
draw, appears as its source. Only a link's destination stays behind its label,
as in any reply. While the message waits, **Start** and **Discard** sit under
it, and **Show as written** beside them shows the exact text Start sends.

A branch uses one status wording on its timeline row, in the sidebar and
inside the branch, such as **Waiting for you**, **Couldn’t start**, **Queued**
or **Context failed**. A collapsed family in the sidebar counts the branches
that are working and those that need attention.

Activity is one panel, and every entry in it is the same row: a status glyph, a
name, a summary of what it acted on, a failure tag when there is one, a duration,
and a chevron. A single tool call, a folded run of them, a thought, and a subagent
delegation all read as that row — only the glyph and what expanding reveals
differ. Browser steps are the exception: a globe and the outcome, such as
**Clicked “Continue”**, with no chevron because there is nothing more to
reveal; their duration stays in the same column. The panel header summarizes the turn as a step count and its wall-clock
elapsed time — from the moment the turn started until it settled, so thinking,
tool calls and waits are all counted once. It ticks while the turn runs and
freezes at the recorded finish; a historical record with no finish stamp shows
the step count alone.

Repeated tool calls fold together: a run of two or more consecutive calls to the
same tool renders as one row (**Read ×4**) carrying a deduplicated summary, a
failure count, and the combined duration, with every member still individually
expandable on a rail beneath it. The same folding applies to a subagent's own
nested steps.

A settled call says nothing about being settled — the absence of a failure tag is
the success signal. A failed one is tagged, and where the durable tool record
knows *how* it failed, that canonical terminal state names the tag (`timeout`
rather than a generic `failed`). Tool names come from a table rather than a
guess, so `memory_search` is never shortened to "Search"; an unlisted tool is
de-underscored rather than renamed.

A thought still arriving stays open, because watching the model work is the whole
reason Activity opens itself while a turn runs; it folds away once it settles.
Its row shows a plain-prose preview with markdown markers stripped, while
expanding shows exactly what the model wrote.

Durations come from the timing the runtime reports for each tool call. Messages
recorded before the console preserved that timing have none, and a missing
duration is shown as nothing at all rather than as zero.


### Search conversations

The Dashboard's search field searches the full text of an agent's conversations, not
just their titles. It queries the web service rather than filtering the page the
browser has already loaded, so a phrase used once in a conversation from months
ago is reachable without paging back to it. Titles are matched as substrings;
message text is matched with SQLite FTS5 over an index the service maintains in
SQLite alongside the conversations themselves.

Only conversation prose is indexed: user messages and the agent's answers.
Reasoning and tool inputs/outputs are deliberately excluded, so a search returns
what was said rather than the machine payloads behind it.

Message text and titles match differently, because they are matched by different
means. Message text is tokenized: each query word matches from the start of a
word, so `deploy retr` finds "deploy the retry monitor" but `onitor` does
not, and accents are folded so an unaccented query still matches accented prose.
Titles are matched as a plain substring, so `onitor` does find a conversation
*titled* "deploy the retry monitor", and title matching folds ASCII case only
— `reunion` will not match a title spelled "Réunion". Adding a word narrows the
results either way.

The tokenizer splits on letters and digits, which suits languages that put
spaces between words. Text in a language written without them — Chinese,
Japanese, Thai — is treated as one long token, so only a query repeating the
whole run will match it.

An answer becomes searchable when its turn settles rather than on every
streaming snapshot, because re-extracting a large message's text every ~50 ms
costs several times the write itself. A turn cut short by a service restart is
indexed on the next open, so nothing is permanently missing from search.

Results are scoped to the selected agent and cover archived conversations,
which appear under their own **Archived** heading rather than being hidden
behind the archive toggle. Each hit shows a highlighted snippet of its best
matching message and, when several matched, how many; a conversation matched
only by its title says so instead. Queries shorter than two characters are not
run.

Titles lead the results, but never take the whole page: half of it is held for
ranked message hits whenever there are any, so a common word appearing in many
auto-derived titles cannot crowd out the one conversation that only mentions it
in a message. A result set that had to be cut says so.

### Discover and reference skills

Typing `$` at a token boundary opens a keyboard-navigable list of skills available to the selected agent. Search ranks exact and prefix name matches first, then token prefixes, partial/fuzzy names, and description terms. The separate **Browse skills** composer control exposes the same live registry without requiring the trigger character; unavailable entries remain visible there with their reason but cannot be selected.

Choosing a result by keyboard, mouse, or touch inserts its exact `$skill-name` reference at the saved caret and returns focus to the draft. It does not submit the message or execute the skill. A sent reference is ordinary turn text plus model-facing intent; the agent prompt defines exact `$skill-name` tokens as explicit requests to use matching instructions. See [Selected skills](/context/skills/#canonical-skill-references) for the syntax and availability rules.

The registry is scoped to the active agent and comes from that running agent's `skillsRoot`, disclosure mode, selected skills, and `ReadSkill` policy. The agent refreshes its in-memory snapshot every five seconds when installed skill files change; the web service never persists a second skill list. Agent switches, registry invalidations, and event-stream reconnects refetch the active snapshot. Loading, empty, unsupported, offline, refresh-error, and stale states leave ordinary composition usable; stale entries are visible but cannot be inserted until a live refresh succeeds.

### Unsent composer text

Text you have typed but not sent belongs to the conversation you typed it in.
Switching conversations or agents puts each one's own unfinished message back in
the composer, and so does closing the console, reloading it, or having the system
evict the installed app from memory: the console writes the text to that browser
origin's local storage as you type — debounced, and again the moment the page is
hidden, which on a phone is the only warning it gets. Sending the message, or
deleting its conversation, removes it.

This is device-local and deliberately plain: the text sits in that browser
profile's storage in the clear until it is sent, cleared or expires, it is never
uploaded, and a draft typed on the phone does not appear on the laptop. A draft
nobody returns to expires after 30 days, the newest 40 conversations are kept, a
single draft is retained up to 32,768 characters, and a browser that refuses
storage (Safari private browsing, a locked-down profile) still keeps the text for
as long as the tab lives. Clearing that origin's site data removes drafts;
**Clear cache…** deliberately does not, because unsent writing is not a
cached copy of anything. Attachments are not part of this: their bytes belong to
the open tab and are staged again after a reload.

### Send while a turn is running

The composer keeps one **Send** action while a response is running. Button Send,
desktop Enter, and **Control/Command + Shift + Enter** all submit the same
immutable UUID-bearing payload; Shift+Enter and touch Enter remain newline. The
browser does not choose between turn and live-input endpoints. The service reads
authoritative state and either starts one normal turn or targets the exact active
Web operation and its harness-owned mailbox. The message displays one of five
delivery states:

- **Steering current run…** while the provider settlement is pending;
- **Consumed by current run** after exact transcript-consumption evidence and
  confirmed host settlement;
- **Queued as next turn** only when non-delivery is proved safe;
- **Delivery uncertain — not retried** when native delivery may have happened;
- **Cancelled** when the active turn is explicitly cancelled before settlement.

After exact consumption is confirmed, the follow-up renders as the operator's
own message at the point the run consumed it: an undecorated user bubble with
the full text (and the quote, when one was attached) that splits the
assistant's Activity disclosure into the work before it and the work after it.
The standalone pending bubble is dropped while that inline marker is loaded;
when the assistant message is paged out, the standalone bubble stays as the
honest fallback. Queued, unavailable, and cancelled guidance never moves
inline and keeps its standalone label. Other channels still show the completed
`↪️ Steered: “<safe preview>”` tool row with result `Consumed by current run`.
This synthetic row carries only a one-line, secret-redacted, path-collapsed
preview capped at 40 Unicode code points; transcripts persisted before the
inline marker keep rendering that row readably.

Queued guidance starts automatically as a normal turn after the current turn
settles. It
uses the conversation's model and effort captured when the message was
offered; a follow-up offered during a turn retains that active turn's route.
Pending delivery and queue state live in the service's owner-private SQLite
store rather than the browser tab. Schema 22 persists a dispatch marker before
the operator request. On restart, unmarked offers recover queued while marked
offers become uncertain and non-promotable, preventing automatic duplicate
fallback. Schema 23 adds a thread-scoped durable submission ledger: replaying
the same UUID and payload returns the current receipt without redispatch, while
conflicting reuse returns `409`. Browser recovery stores only the thread and
submission UUID, then reads that receipt; it never persists draft/file content
or automatically posts again. Back up the database before upgrading: a
schema-22 Web binary refuses schema 23, and rollback requires restoring a
compatible backup, losing later writes. Deploy the targeting-capable operator
before Web. An older operator visibly queues `unsupported_targeting` instead of
guessing a current run. Each live follow-up is limited to 8,000 characters,
with at most 100 unsettled entries per thread.

Live guidance is text-only. When attachments are staged during an active turn,
the server durably rejects the submission before claiming or deleting uploads,
and the browser restores the full authored text, structured quote, and staged
files. Once the response finishes, an intentional new Send uses a new UUID and
the ordinary attachment turn path. For quoted live guidance, the server formats
the Markdown blockquote for the operator while retaining the structured quote
and exact authored text in the transcript.

## Structured AskUser forms

When an agent calls the channel-agnostic `AskUser` tool, the web console keeps
the current turn open and renders every remaining question together in one
form. Each question shows its short header, prompt, two or three described
choices, and a free-text field for a custom reply. Single-select questions use
radio controls; multi-select questions use checkboxes and may combine proposed
choices with a custom reply. Submitting the complete form resumes the same
model run rather than creating a new user turn.

An `AskUser` call may contain one to five questions. Each card reconciles by its
exact `interactionId`, so an older run cannot adopt a newer ask from the same
conversation. One backoff poller serves the selected thread, including after a
refresh and after the tool call becomes terminal. The agent preserves the
asking tool's single-consumer long-poll contract while separately retaining up
to 512 terminal snapshots for at most 24 hours. An answer submitted through a
different destination therefore converges in the console without a manual
refresh. Once terminal history is evicted, or when an agent restarts/offlines,
the card renders unavailable and non-actionable; expired and cancelled cards
are also non-actionable. Submission remains server-authoritative and rejects
stale, missing, or invalid answers without optimistic success. Older agents
without exact lookup remain usable with a non-actionable degraded card.

When the interaction reaches a terminal state, the completion state replaces
the form rather than leaving disabled controls behind. Answered interactions
show `Answered` and add either one compact answer line or a question-
attributed list in recorded order. Resolved option labels take precedence over
custom replies. Because this is the owner-private operator console, custom-only
answers show their text; unknown questions and unknown-option-only answers are
omitted. If nothing is resolvable, the generic completion text stands alone.
The completion container retains semantic `role="status"` markup. Cancelling
the turn cancels its pending question set, and an expired or already-completed
form cannot submit stale answers. Older agents that do not advertise the
`askUser` capability remain usable, but the console does not poll them for
pending forms.

## Quote message text

Select text rendered in a user or assistant markdown message and choose **Quote** from the floating toolbar. Reasoning, tool payloads, errors, attachments, and an already-rendered quote are not selection targets. The composer keeps one quote at a time, shows a dismissible preview, and clears it when you switch agents or threads.

The quote is persisted with the new user message as `{ text, messageId }`, so it survives reloads and is rendered separately from the authored message. The operator receives a Markdown blockquote followed by the authored text, while the transcript and automatic title keep the exact text the user typed. The service rejects a source message from another thread. A quote alone is not sendable, and the formatted quote plus message must fit the existing 200,000-character turn-text boundary.

Programmatic callers can use the optional `StartWebTurnInput.quote` field:

```ts
import type { StartWebTurnInput } from "@mono-agent/web";

const input: StartWebTurnInput = {
  text: "Please expand on this.",
  quote: { text: "The selected response text", messageId: sourceMessageId },
};

await fetch(`/api/v1/threads/${threadId}/turns`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(input),
});
```

## Response notifications

The bell in the Dashboard header opens the **Inbox**: one newest-first list,
across every agent, of the replies, blocking questions and stopped runs that
push would announce, recorded whether or not push is on, for 30 days. Use it to
find finished work after missing a notification, with notifications disabled,
or after the console was closed. Each row names the agent and conversation and
opens it at the message the notification is about — the reply, the failed or
stopped run, the automation result, or a still-waiting question's card —
loading earlier history when needed, then highlights that message. A row the
console cannot tie to a message (some recorded before this
console version) opens at the latest message and says so. Only the row you
opened is highlighted, even when several notifications share a conversation.
A question shows **Needs your answer** only while it is still waiting. The
Inbox opens on **Unread**, even when you are caught up; **All** shows the full
history, and your choice stays while the Inbox is open. **Unread**, **All** and
**Mark all read** work on this device only, like the sidebar's unread dots;
opening the Inbox marks nothing read. While push notifications are on for this device the bell is
drawn in the accent colour, whatever the unread count, and its tooltip says
so; a blocked, unsupported, off or disconnected push setting leaves it plain.

Use **Settings → This browser → Notifications**, or the push control at the
foot of the Inbox, to opt into durable Web Push. Opening the page does not request
permission or create a subscription; turning on notifications does. The page
shows the browser’s permission and can queue a test for a connected subscription.
If background push is disconnected, use **Reconnect** or turn notifications off
for this device. Test notifications are limited to one every ten seconds. The server notifies for a completed response (including a cron/webhook-created **CRON** or **WEBHOOK** thread), a blocking `AskUser` question, and failed or interrupted runs. An automation run answered explicitly to the web console (a `web:new` delivery) notifies through the same completed-response push on its durable Automations thread. Runs answered to Telegram or Slack stay visible in Automation history but do not also create a browser push. A test notification is queued immediately after registration. Notification clicks focus or open the exact same-origin conversation.

The opt-in is stored per browser origin, so localhost, a LAN hostname, and a Tailscale HTTPS hostname have independent preferences and permissions. The browser keeps only the opaque server subscription id and a one-way digest of its endpoint, then reconciles its `PushManager` subscription with the server on load. A browser-reported subscription rotation is registered from the service worker even with no console window open and atomically retires the old endpoint; transient repair failures receive bounded in-event retries, and the page digest repairs rotations on the next load when that lifecycle event is unavailable or the retry window is exhausted. Application-server-key rotation unsubscribes and reconnects when browser permission allows it. Turning notifications off records the local opt-out first, retires the server subscription, and unsubscribes locally; an interrupted server deletion is retried on the next load, and an already-deleted record counts as complete cleanup. Browsers without a confirmed active push subscription keep the older hidden/unfocused response-notification path while the page is alive, avoiding a silent regression and disabling that fallback as soon as push is confirmed.

When a terminal turn or completed `web:new` thread creates a push, the server event and per-device delivery rows are committed in the same transaction. Each logical event retains a distinct Web Push topic, so display grouping does not collapse pending deliveries at the push service. A pending `AskUser` snapshot is enqueued idempotently when discovered, ignored after expiry, and rechecked immediately before delivery. An unavailable agent makes that check retry rather than falsely marking the question resolved. Initial delivery waits three seconds. During that window, a focused page acknowledges only when the exact conversation is visible, using the subscription id stored by that origin and an ephemeral HMAC token delivered over SSE. This is an origin-scoped suppression check, not device authentication; LAN/tailnet reachability remains the console access boundary. Claiming the outbox row wins the race, so late or lost acknowledgements deliver rather than silently dropping an update. Retries use bounded exponential backoff until the event expires. Subscriptions are retired on `404`/`410`, on a resolved unsafe endpoint, and on `400`/`403` bodies carrying the strict `BadSubscription` or `UNREGISTERED` reason allowlist. Transient DNS resolver failures retry without retiring the browser. Ambiguous `401`/`403` responses degrade push health without guessing that the subscription expired, and the vendor-origin circuit opens only after repeated failures span at least two distinct subscriptions.

Notifications lead with the conversation title (or the agent name when no title is available). **❓** marks blocking `AskUser` questions and completed replies whose final question or quick replies invite a response. The body leads with the question rather than the beginning of a long reply. If a reply exceeds the 64,000-character scan limit, the console skips closing-question detection and previews the beginning of the reply unless it has explicit quick replies. **⚠️** marks failed or interrupted runs; user-cancelled runs stay quiet. Scheduled and webhook replies identify their origin in the body. The agent name appears in the body only when the console knows more than one agent.

Titles and previews are bounded to 180 code points, with obvious Markdown removed, common credential shapes redacted, and control and bidirectional characters stripped. Previews use final assistant text and at most two short reply options, the active `AskUser` question (the `AskUser` header only if the question text is empty), sanitized failure text, or a fixed status. Reasoning, tool payloads, telemetry, `AskUser` framing and choices, endpoint URLs, and subscription keys never enter the payload or browser API.

On platforms that support notification replacement, the most recently delivered alert replaces the previous one for the same conversation. The console clears delivered alerts for the conversation you're viewing when the page is visible and focused. Answering an `AskUser` also clears its input alert. Dismissal is best effort: a declarative notification shown without a service worker, such as on some iOS installations, may not be exposed through the registration's notification list. The operating system controls rendering, alert sounds, and grouping.

The web service and outbox are self-hosted. Web Push itself necessarily sends an encrypted request through the push service selected by the browser vendor; this is not a direct connection to the device. The server accepts only HTTPS port-443 endpoints with public DNS results, repeats that DNS check for every attempt, pins the request to a validated address, and never follows redirects. On iPhone and iPad, serve the console over HTTPS and install it with **Add to Home Screen** before turning push on.

## Run controls and context

Pointer/touch opening and model or effort changes do not focus the search input;
keyboard opening retains search navigation. LM Studio and Ollama models confirmed
as embedding-only by native metadata are omitted from chat choices, including
configured aliases. Unknown metadata preserves compatibility; names are not used
to guess a model's purpose. Memory embedding configuration is unaffected.

The run-settings control marks whether the conversation is running on the agent's
default or on a choice made here, and while an override is in force the picker
offers to reset back to the agent default. It uses a searchable model picker with the selected model's supported reasoning-effort choices in the same popover. Configured models use their configured display name when present and otherwise use the running agent's catalog name. A persisted catalog-only selection stays visible by its canonical reference when lazy provider metadata is absent, fails, or omits that model. While no metadata describes that model at all, its current effort and the shared compatibility ladder the agent accepts remain controllable, without reverting to the agent default; once exact metadata loads it supplies the catalog display name and the advertised ladder, which may narrow, keep, or remove those choices. A model choice applies immediately but leaves the picker open so effort can be chosen next; the explicit **Close** action finishes the interaction. The running agent captures those capabilities at startup from configured/local Pi metadata and Pi's built-in catalog, which covers every bundled provider (Anthropic, GitHub Copilot, OpenAI Codex, OpenCode-Go, and more). If that snapshot marks a model as reasoning-capable but cannot confirm its exact levels, the picker hides the effort control entirely, default row included, instead of substituting the global effort ladder. Silence is different from that claim: older agents that omit per-model metadata retain the global ladder for protocol compatibility. On narrow screens the picker becomes a full-width bottom sheet so every advertised effort level remains reachable without overflowing the viewport. **Default model** delegates model selection to the agent. The default effort names the effective configured value, such as **Default · High**; when the agent leaves that choice to its provider, the control says **Default · Provider** instead of guessing a level. Choosing either default clears the conversation override.

**Starred presets** sit above the models in the same scrolling list. **Star
current** saves the conversation's effective model, reasoning effort and context
window for this agent, even when they are inherited. Once they are starred,
that star is marked current and the action disappears; remove the star with
its own **Remove** button. The current mark follows the effective settings, so
a star equal to inherited settings is marked too, and applying it sets those
values on the conversation explicitly. Up to 8 stars are kept per agent in the console's SQLite
database, so every device using this console sees the same list, in the order
they were starred. Applying a star sets all three on the current conversation as
one change, with the same **Undo** as `/model`; it never sends a message and
never changes the agent's defaults or **New conversations** settings. A star
whose model this agent no longer advertises (by exact ID in its configured list
or a loaded provider catalog), whose effort or 1M window is no longer offered,
whose catalog can't be checked yet, or whose agent is offline stays listed with
the reason and can still be removed. Apply waits while a response or a manual
compaction is running. A star whose catalog check has expired is checked again
instead of being applied, and the picker or `/model` stays open meanwhile.
**Star current** waits until this tab knows the model's context-window support,
so it never saves a 1M conversation as Standard. Search covers stars by model, effort and
window; provider filters apply only to the model list. Stars are not offered
when editing fallback routes or **New conversations** defaults, and an older
console server that does not report stars shows none.

The picker is labelled **Next turn** because it is not evidence about the run
already on screen. The conversation header carries no run attribution. Below an
assistant message, the server-owned route marker appears only when that run
deviated from what was asked of it: a fallback, a recorded route transition or
same-model retry, an effective thinking level the provider did not honour, or an
unsettled run already attempting a different model than the requested one. The
conversation's current selection has no say in that decision, so changing the
model later never adds or removes a marker on an older turn; the transcript's own
route marker records that switch where it happened. A fallback warning always
appears there, even when its answering model matches the
current selection, and names the requested and answering models plus the
runtime's classified reason when one was reported. Its disclosure shows the
bounded route chain, same-model retries, route effort, and Pi's effective thinking
level. Failed chains name the last attempt without claiming that it answered.
Raw provider errors and request identifiers remain outside browser payloads.

Open **Settings → Agent → Advanced → About this agent** for the running agent build
and **Settings → Console → About this console** for the server build. The display shows the package version, an abbreviated commit when known,
and **modified** for a build from dirty sources. The agent shows **Differs from
console** if the package versions differ, if both commits are known and differ,
or if both source states are known and one is clean while the other is dirty.
Managed closure IDs and Node ABIs do not affect the hint. An older or offline
agent can show **Unknown build** without affecting capability detection or
stored history. This is independent of the browser service worker's update
notification; it does not check for or apply updates.

Open **Settings → Agent → New conversations** for the defaults used when
the web console creates a new conversation. Model and effort can each
inherit resolved config or be overridden. **Revert to config** clears both
overrides in one click.
Creation snapshots the effective pair into the new conversation, so later
settings changes never rewrite existing conversations. The layer applies only
to interactive web-console creation: Telegram, Slack, cron, webhook, API, and
TUI requests continue to use their own configured or request-scoped values.

When a process-job event must start a standalone revival turn, it
re-reads this conversation snapshot immediately before admission. A wake that
can be steered into the active run instead keeps that run's existing route.

The context control uses exact per-request measurements. The Pi runtime publishes a normalized `context_usage` telemetry event as each assistant message ends, so a tool-calling turn produces one measurement per provider request rather than one per turn. A percentage appears only when that same exact event carries the serving model's context window. Billing telemetry stays separate and is never converted into an occupancy measurement: `usage_update` is the run's cumulative cost receipt, carrying its cost and processed tokens. While a Pi run works it is refreshed with a "so far" receipt marked `provisional` after each billed request (cost only, no token counters, so it never reads as occupancy); the final receipt replaces it, and the console keeps one such part per run route, replaced in place. A fully priced "so far" receipt counts as a number while its message runs; once the message is cancelled, failed or interrupted with it still as the latest receipt, it counts as unknown with that amount known. Durable message/tool-history storage size is never added to a provider measurement; only history actually sent in that request is already included by the provider.

In the header the control is a single percentage, because it shares one narrow row with the model picker on a phone. Token totals, measurement state, and cost all live in its popover; the percentage itself carries the state as colour, and its accessible name still reads the full summary aloud.

The header never calls an in-flight measurement current. A running turn is labeled **Updating** in the popover; failed, cancelled, and interrupted turns ignore their own snapshots and retain only the prior successful **Last measured** value. Changing the selected model also labels the previous model's value **Last measured** and names that measured model. Switching an eligible model between its standard and 1M context window does the same: the latest value keeps the window it was measured on and reads **Last measured** until a reply on the newly selected window reports, while the model control shows a compact **1M** badge for the next reply. A 1M run whose window was capped below 1M (for example by a learned provider limit) stays current and says which window it got; the selection is a request, not a provider entitlement. A running or successful compaction invalidates every older value immediately, showing **—** in the header and **Awaiting** in the popover until a newer exact provider measurement arrives. A skipped or failed compaction does not invalidate the prior measurement. This is why an exact value may legitimately decrease after compaction.

The cost breakdown includes a separate **Compaction** line for directly observed
context-summary requests. This is an included subset of the total, not a
surcharge. Rejected/failed summaries still count when usage was reported. Unknown
costs display as **unknown**; mixed pricing shows its priced part as a `$X+` floor
(announced "at least $X"), not zero. Child
summary spend stays in the existing subagents subset. Manual accounting notices
add their reported cost to the prior answer without generating a new turn.

The popover keeps aggregate last-turn processed tokens and accumulated conversation cost separate from context occupancy. Older conversations without exact telemetry show **—** and may still show their processed-token breakdown and cost; no aggregate number is converted into a context percentage.

Reported cost and processed tokens include what the run's subagents spent. A delegation is work the run asked for and is billed to the same account, so the Pi runtime folds each subagent's reported usage into the parent run's own before publishing it — which is also why exported metrics agree with the console. The trade is attribution: a subagent running on a different model has its spend reported under the parent run's model, which is the right answer for a run total and the wrong one for a per-model breakdown.

Assistant reasoning, routine tool calls, subagent delegations, and context compactions share one compact **Activity** disclosure without changing their order. Each compaction is one row that updates from running to succeeded, skipped, failed, or interrupted instead of producing duplicate start/end rows. Pi's before/after token counts are estimates and carry a `~` prefix; provider summary text is never displayed. Activity opens while the message is running and force-collapses when the message completes, fails, is cancelled, or is interrupted; it can be reopened afterward, and individual tool payloads remain collapsed inside it. Standalone interactive tools remain outside the group.

A background `Exec` or `Bash` launch whose completed tool call contains the
exact persisted process-job receipt also shows lifecycle evidence in that
response's Activity. A start row requires a real start stamp: queued or starting
admission alone is not presented as running. Every terminal outcome gets one
row at the point its exact wake was consumed: where a wake steered into the
active assistant stream, or first in its follow-up assistant message. A wake
marker suppresses launch-adjacent terminal placement; without one, the terminal
row remains beside the launch as a fallback. Unavailable completion time,
duration, exit code, or signal is simply omitted. Association uses exact
job/tool/thread identity, never prose or timestamp proximity. Both the launch
response and card must be loaded, so legacy launches and paginated-out receipts
honestly remain stack-only.
Receipt-bearing launches stay as separate tool/event runs; ordinary adjacent
same-tool calls keep their existing grouping.

An `Agent` call is one foldable row inside Activity — profile name, the model's short task label, and a `4 tools · 12.4s · $0.0042` summary — that **owns** the tool calls its subagent made rather than listing them as siblings. The price appears when the runtime priced that subagent's model, and is the one place a single expensive delegation is identifiable; the run total it folds into cannot say which one spent it. Opening the row reveals each child call indented, individually foldable for its input and output, followed by the report the subagent sent back. Nesting keeps concurrent delegations readable when the provider overlaps them: their events interleave, so a flat transcript would shuffle several agents' work together. `Agent` calls can overlap even when stateful tools are offered; an invoked stateful, MCP, or unknown call is an exclusive barrier for the batch. A child that failed is marked without marking the delegation that contains it, and a delegation whose parent call was never observed (a truncated or replayed stream) still renders from its children alone.

The child run's model and any fallback appear inside its own delegation row.
Parent and child routing attribution stay independent.

Every expandable Activity row is one line at every width: the tool name and status hold their place and a long argument is truncated with an ellipsis, so a list of rows stays scannable rather than reflowing into a ragged block on a phone. Expanding a row reveals the full value. A browser step has nothing to expand, so its outcome wraps instead, with its tags beneath it on a phone. The nesting rails narrow below 560px and the settled Activity list scrolls with the page instead of inside its own box. Individual tool payloads stay height-capped and selectable so their output can still be copied on a phone, and they wrap within the panel rather than extending past it.

Background `Exec` and `Bash` jobs appear once in a stack after the loaded
transcript. Queued, starting, and running cards stay visible by default. Every
terminal outcome is hidden until the operator expands history; that choice is
remembered per conversation for the browser session. The header keeps neutral
active and history counts current because every loaded card remains mounted. If
older messages are available, the stack says its count covers loaded messages
and expanded history points to **Load earlier messages** rather than claiming a
whole-history total.

Each running card polls its exact source- and thread-bound projection once per
second in Full data mode and at the slower two-second Lean cadence, and shows a
redacted tail of roughly the newest 100 stdout/stderr lines. Polling pauses while
the tab is hidden and reads immediately when it returns. The card opens when the
first output appears. Collapsing it is sticky through later output and
settlement, and scrolling upward pauses bottom-follow until the tail is near the
bottom again. Live chunks remain memory-only in the agent; the web service does
not write each refresh to SQLite or broadcast it as a message delta. The same
bounded final tail remains behind the card after settlement.

Lifecycle rows never poll, expose output, offer cancellation, or repeat the
wake response. The separate stack remains the single live operational owner.

Type `/` in an empty composer to open the keyboard-friendly command popover for available actions such as run settings, starting a new conversation, or stopping an active response. Type `$` to find an available skill, or use **Browse skills** without entering a trigger.

## Shared Chrome

Ask normally in an ordinary web chat or the Chrome side panel. With
**+ → Agent access → Browser** checked (the default on compatible versions),
the agent can start a browser without asking first when it helps. Connected
Chrome can use your sign-ins, but only in this chat’s tab group. Share an
existing page separately. For other tasks the agent can choose an isolated
browser without sign-ins. The first use locks the mode for the response.
Installing or reading a skill doesn't grant access. Check the extension
and agent in **Settings → Console → Chrome extension**.

One [Browser card](/observability/chrome-extension/#the-browser-card) above
the composer shows this chat’s current session, not a global connection
badge. Expand it for tab titles, host names, exact-tab focus and on-demand
screenshots. Each action stays in **Activity**. The card stays compact while
the chat’s Chrome group has tabs; an isolated summary lasts until the next turn.

Choose **+ → Use Computer** to give one message, and the follow-ups you send
while it stays selected, the agent's configured desktop tools
(`tools.computerUse`). This is independent of browser access. The
choice applies to this chat in this window until you remove **Use Computer ×**
or reload. It appears only for agents that support it, and explains when the
console or agent is offline or desktop control isn't set up. Selecting it makes
no request and starts nothing. Messages sent without it don't get the desktop
tools up front, and wake-ups and background work never get them. See
[Computer use](/tools/computer-use/#choose-desktop-control-for-a-web-message).

When desktop control is configured but not selected, the agent can also
start it on demand. The browser card and desktop status have independent
**Stop** controls for the rest of the response. A step already running may
have taken effect. The agent cannot restart that tool in the same response.
Follow-ups queue after access starts. In **+ → Agent access**, turning off
**Browser** stops agent-started browsing for this chat’s running and queued
messages as of the moment the console handles Off. It does not revoke access
for messages accepted later from another window. **This computer**
controls future messages. Preferences apply only in this chat in this
window until reload. Voice recordings never enable agent-started access. See
[Computer use](/tools/computer-use/#when-the-agent-starts-it-itself).

If a send is unconfirmed, check its receipt before sending another draft.
**Close if unsent** prevents a delayed message from starting if it hasn't
already arrived. It won't cancel accepted work or send the current draft.

The card also shows when Chrome needs your attention:
- **You're driving**: you took over a tab, and the agent's input there pauses
  until you hand it back or stop for 30 seconds.
- **Needs you**: complete sign-in or verification yourself, then press Done
  or Cancel on the card or in the page. Never send passwords or codes in chat.

Cron and webhook conversations never use shared Chrome. See
[Tool Policy](/tools/policy/#browserstatus-and-browserhandoff) for the agent's
`Browser`, `BrowserStatus` and `BrowserHandoff` tools.

## Suggested quick replies

An agent can call `SuggestReplies` to attach 2–8 non-blocking choices directly
beneath its final answer, including web-bound background/job wake replies.
The compact buttons wrap on mobile and support keyboard navigation. Clicking
one appends its label to the composer on a new line if there's already text.
You can combine choices and edit the draft before sending it yourself. The
current agent run never waits for a choice. The choices are stored with the
answer and survive reload. They remain readable but disabled until the answer
settles, after any later user message, or when the conversation is no longer
selected. Settled choices still work during another run if the composer is
available.
Use `AskUser` instead when a run must wait for the operator's response.
See [web-only quick replies](/tools/rich-replies/#web-only-quick-replies) for
validation, tool policy, and unsupported-destination behavior.

## Reply files and MCP Apps

Assistant replies can include host-owned file or MCP App references when the
running agent advertises those additive operator capabilities. Reply files show
a message-bound download action; the service reauthorizes the exact
thread/message/part and the agent rechecks size and SHA-256 integrity before any
bytes stream. No host path or agent capability URL enters the browser DTO.

In an assistant reply, generated images are gathered below the answer, so a set of them reads as a set regardless of how the agent interleaved them with its prose.

### In-place files

An answer can place its own files where they belong with image syntax:
`![Title](reply-part:<part id>)`. The console looks the id up among that
message's reply files only, so an id from another message, a forged id or an id
with no file shows as its plain title and grants nothing.

- **On a line of its own** (also inside a list item or a quote), a picture shows
  at its natural ratio, never upscaled and at most 560px tall (60% of the screen
  height on a phone). Adjacent pictures form one row at a common height, each at
  its own ratio and none cropped. Any other file is a [file row](#file-rows)
  titled with the reference's title. An `.html` file is a live page; see
  [HTML visuals](#html-visuals).
- **Inside a sentence or a table cell**, a picture is a small thumbnail that
  opens the viewer, an `.html` file is its underlined title, which opens it in
  a dialog, and any other file is its underlined title, which downloads it.
- **A file that could not be published**, `![Title](reply-part:failed-<code>)`,
  is one quiet line in the list of files: `Couldn't show "Title": file not
  found`. The rest of the answer always shows.
- **While an answer streams**, a reference still arriving at the end is hidden,
  and a written path such as `![Chart](tmp/chart.png)` is a pulsing box with its
  title. A local-looking path is never requested; after the answer settles it is
  its title.
- Files placed in the answer are not repeated below it. Files the answer does
  not place are gathered below it as before, in the same picture row.
- The viewer pages across every picture in the message and has a fit-to-width
  mode for tall pictures. Natural sizes are remembered per content hash in the
  browser, so a second visit does not jump.
- SVG shows as a picture. The console fetches its bytes and shows them through
  a Blob it typed itself in `<img>`, where an SVG runs no script; the server
  keeps serving SVG as a download. Lean mode keeps pictures, SVG included,
  tap-to-load.
- Search, thread previews, job cards, push previews and **Copy** show each
  reference as its title. PDF export prints a referenced picture or HTML page in
  place and names any other referenced file there.

A picture's bytes are bought once, whatever the transcript does around it. The
same image identity is fetched a single time and shared from one in-memory blob
cache rather than re-downloaded each time the message is re-projected, and a
picture starts loading as it comes within about a screen of the viewport instead
of on render. In Lean data mode nothing is bought until you tap the tile — for
the console's own stored copies as well — and the tile says what asking will
cost. A device-restored transcript holds no capability URLs, so its pictures
re-request access before they can be shown.

Generated images are kept. A reply artifact is otherwise proxied from the agent
and never stored, so a `png`, `jpeg`, `gif`, or `webp` reply would stop resolving
at the agent's retention deadline and show as broken whenever that agent is
stopped. The service instead fetches each one once — at the end of the turn that
produced it, and on read for anything that attempt missed — verifies its declared
size and SHA-256 before writing anything, and keeps the bytes beside uploaded
files under `~/.mono-agent/web/uploads`. The image is then served from the same
stable, token-free path an upload uses, so it survives the access window, the
retention deadline, and the agent being stopped. Every step is best-effort: a
failed fetch, a hash mismatch, or an offline agent leaves the part on its
ordinary capability path and never affects the turn. An `svg` or `.html` file
is kept the same way but stays a download on that path; other file types are
not kept — they keep the capability path.

Each browser capability is projected for an exact thread/message/part with a
ten-minute access window that never extends the reply part's retention deadline.
Its expiry is quantised down to a five-minute bucket, so a key lives between five
and ten minutes and the same picture asked for twice inside one bucket is the
same URL — which is what lets a running turn's transcript still answer `304`
instead of moving its ETag once a second. The bytes come back
`private, max-age=<what is left of the key>, no-transform` with
`Accept-Ranges: none`, so a second read inside that window is answered by the
browser itself.
An authentic capability used after that window returns `reply_access_expired`;
forged, cross-thread, unknown, and otherwise invalid references retain the
generic not-found response. On `reply_access_expired`, the PWA automatically
asks the exact-origin access route to re-project the authoritative retained part
and retries the attachment download, app resource, or app bridge request once.
If that recovery is exhausted, the file row offers **Refresh access** and the
app card offers **Refresh app access**. A refreshed capability is neither a
persisted credential nor a retention extension.

MCP Apps run only while their exact originating MCP connection is live. The PWA
uses a nonce-bound double iframe with opaque origins and exactly `allow-scripts`;
an intersected clipboard grant adds only `clipboard-write` at both levels. Its
fixed same-origin outer proxy has a no-store, route-local executable CSP and
receives invocation binding from its direct parent; matching repeated
configuration re-arms the bridge while delayed host-ready remains ignored,
without allowing origin or identity replacement. Because inner `srcdoc`
inherits the response policy, the proxy envelope omits the capability
directives owned by the required canonical inner meta CSP. The SPA shell retains
`script-src 'self'`, no invocation data enters the proxy URL, remote script
origins remain denied, and a second inner-frame navigation removes the app.
Tool calls, links, and context updates use an inert, focus-trapped confirmation
dialog; tool arguments are bounded and secret-key-redacted. Resource reads are
limited to the exact `ui://` URI registered for that invocation.

See [Reply files and MCP Apps](/tools/rich-replies/) for native Slack/Telegram
delivery, fallback behavior, producer/bridge limits, retention, and connection
eviction.

## Diagrams

A fenced code block marked `mermaid` in a finished message is drawn as a
diagram in the console's colours, light or dark, and is redrawn when the
palette or scheme changes. While the message is still being written it stays a
code block. Source Mermaid cannot read stays on screen as code with a one-line
note saying why.

The drawing is shown only as an image, on the panel colour, at its natural
width up to the column and at most 560px tall; tap it to open the message's
viewer. A gantt chart is laid out for the column it is shown in, never narrower
than 360px. Labels on coloured fills (mindmap branches, pie slices, gantt bars,
timeline sections) are kept at 4.5:1 or more in every palette, light and dark. Under it is the
diagram's title (its `accTitle`, else a front-matter `title`, else
“Diagram”) and a **More** menu: **Copy source**, **Show source** (then
**Show diagram**) and **Download SVG**. Text shown as written, such as a branch
brief awaiting approval, never draws a diagram.

Mermaid is loaded only when a diagram is first drawn, and each diagram type
loads its own part the first time it is drawn. These scripts are kept out of
the service worker's precache, so a console that never shows a diagram never
downloads them. Once fetched they are cached, so diagrams of the types already
drawn on this device also draw offline; a type not yet drawn here needs the
network once. If the renderer cannot be loaded, the source stays as code with
“Couldn't load the diagram renderer.” and **Try again**; if a second try fails
too, reload the console.

In Lean data mode a diagram shows its source and **Draw diagram** until the
renderer is cached. That first tap is consent for the renderer as a whole:
other diagram types, and the renderer's own updates, then load as they are
needed without asking again. Telegram and Slack keep the block as code; PDF
export draws it with the same renderer and colours, and keeps the code when it
cannot.

## HTML visuals

An `.html` file an answer places on a line of its own,
`![Latency by release](reply-part:<part id>)`, runs as a live page where it is
written: transparent, unframed, as tall as its content, with its title, an
**Expand** button and a **More** menu beneath. Inside a sentence or a table cell
it is its underlined title, which opens it. An HTML file the answer does not
place stays a file row below the answer.

- **The page.** It is an ordinary web page: scripts, canvas, inline SVG,
  `eval`, `data:` media and nested `srcdoc` frames all work, in every browser.
  A file that starts with `<!doctype`, `<html`, `<head` or `<body` is left as
  written; any other file is a fragment and also gets a small optional kit of
  classes for stats, bars, charts, timelines and tables. Either way the page
  receives the console's colours as CSS variables (`--text`, `--accent`,
  `--viz-1` to `--viz-6` and the rest), light and dark, and a nested
  `srcdoc` page gets the same colours and a height that fits its content. A
  `<pre class="mermaid">` block in the page is drawn by the console and
  returned as a picture.
- **Sound and the screen.** Sound starts after a tap, as on any web page. On an
  iPhone in silent mode Safari mutes Web Audio but not media, so when a page
  creates or resumes an `AudioContext` during a tap, the console's script first
  starts a silent looping `<audio>` in the same tap and the page's sound plays
  even in silent mode. This happens only in Safari and only for a page that uses
  Web Audio; a later tap starts it again if the system paused it while the page
  still plays. It stops once none of the page's audio contexts is running. A
  page that leaves its context running keeps it, and other music on the phone
  may stay paused until the page closes its context or is unloaded. A page may
  keep the screen on with `navigator.wakeLock.request("screen")`, except in
  the Chrome side panel.
- **Expand** opens a second copy of the page in a dialog that scrolls; Escape
  (also from inside the page, unless the page uses it), the backdrop or Close
  closes it. In that wider sheet the kit's charts and bars take the full width
  and charts grow taller; in the text column they stop at 640px. **More**
  offers **Reload**, **Hide** (then **Show**), **View source** and
  **Download file**. A download uses the console's own copy first, then the
  agent, and says so when neither works.
- **Height.** A page is as tall as its content, however long: the conversation
  scrolls, not the page. A page that follows its frame
  (`min-height: 100vh`, `height: 100%`) settles at the height it has when it
  first lays out in a 160px frame, the same on every visit, Reload and palette
  change; what it lays out past that scrolls inside it. A page that grows again
  each time its frame does, such as a chart that refits itself, is followed
  more and more slowly after 30 such steps, down to one every ten minutes;
  until then it scrolls inside, and a tap or a key brings it up to date. A page made only of absolutely placed
  elements uses its scroll height. Nested pages follow the same rules.
- **Loading.** A page loads as it comes within about 600px of the screen and
  stays hidden behind a pulsing box until it says it is ready. A palette change
  reloads it; light and dark switch inside the page without a reload. At most
  six pages run at once, an open dialog included; the one farthest from view is
  unloaded, keeps its height and offers **Tap to open**, and also comes back on
  its own after it has left the screen and returns. Its height is remembered per
  file, so a second visit does not jump.
- **Lean mode** opens pages up to 32 KiB on their own; larger ones wait for a
  tap that names their size. Pages over 2 MiB always wait for a tap.
- **Old conversations and expired access.** The console's own copy is used
  when there is one, else the reply's access, minted again when it is within 30
  seconds of expiring. A page that loads but never says it is ready is tried
  once more with fresh access, then shows “Couldn't load this visual.” with
  **Retry**.
- **A page that froze the tab.** Just before a page opens, the console notes it
  in local storage, and removes the note when the page reports that it is alive
  1.5 seconds after loading, when it is closed, or when you leave normally. If
  the tab died in between, that page shows “Didn't finish loading last time.
  Tap to open” the next time instead of opening on its own.

The page is served by `GET /api/v1/uploads/:id/visual` (the console's copy) or
`GET /api/v1/threads/:t/messages/:m/reply-attachments/:p/visual?expires&token`
(the reply's access), both only for `text/html`, with
`Content-Security-Policy: sandbox allow-scripts; default-src 'none'; script-src
'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:;
media-src data: blob:; font-src data:; form-action 'none'; base-uri 'none';
frame-ancestors 'self' <extension origins>`, `Connection-Allowlist: ()`,
`X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`,
`Cross-Origin-Resource-Policy: same-origin` and
`Cache-Control: private, max-age=300`. `/content` keeps serving the same file as
a download. The frame is `sandbox="allow-scripts"`, never with
`allow-same-origin`, so the page cannot reach the console, its storage or its
API, and the console accepts messages only from frames it created. Its only
permission is `allow="screen-wake-lock *"`: the sandboxed page has an opaque
origin, and WebKit grants the lock only with `*`.

**Risks we accept.**

1. **Safari and iPhone.** WebKit lets WebRTC past the page's policy. A hostile
   or tricked page could send out whatever is inside it. Chrome contained every
   route we tried.
2. **Freezes.** A page stuck in a loop freezes the whole tab in Safari. The note
   above stops it repeating when you reload; a freeze that starts later than 1.5
   seconds after loading is not caught.
3. **Misleading content.** A page can draw fake buttons or text. It cannot act
   on the console.
4. **Battery.** A page can keep the processor busy while it is on screen. Use
   **Hide** or **Reload**.
5. **Links** inside a page do not open, and nothing loads from the network.
   Links belong in the answer's text.
6. **Firefox and real iPhones** are not tested.

Telegram and Slack are unchanged: the HTML file arrives as an attachment. PDF
export draws a placed page as the console first shows it, and names one
gathered below the answer.

## File rows

A file that is not shown as a picture or a live page is one row when it stands
on its own line in an answer, below it, or in a message you sent: a small sheet
of paper (Play for [audio](#audio)), the title over `Kind · size`, and a
Download mark at the end. Rows
one after another share a rule and read as one list. Inside a sentence or a
table a file is its underlined title, and files waiting in the composer keep
their chips.

- **Title and kind.** The title is the one the answer gave the file, or the
  file name. The kind is in plain words (`CSV`, `Spreadsheet`, `Word document`,
  `ZIP archive`), taken from the file name, then the media type, then the
  extension as written. When the title is not the file name, the name is the
  title's tooltip and part of Download's accessible name.
- **Download.** For an agent's file, the mark shows a tick for about three
  seconds once the download starts, then the row is at rest again; nothing
  appears under it. Progress and the result are announced to screen readers. A
  file you sent is an ordinary download link, so the browser shows its progress.
- **When an agent's file fails.** The reason stays under the row until you act, and the
  mark becomes words: **Refresh access** or **Try again**. A file that is no
  longer available says so and has no Download.

## Audio

An audio file an answer places on a line of its own, or an agent's audio
gathered below an answer, is a [file row](#file-rows) whose sheet is **Play**:
the title over `Audio · 4 MB`, and Download at the end. Nothing is fetched
before you press Play, in Lean data mode or otherwise. Inside a sentence or a
table cell it is its underlined title, which downloads it. A recording you
send is a voice note and an audio file you send is a download, as before.

- **Playing.** One press starts it, and the row's second line becomes the
  position: the time so far, a track and the length. Drag or press the track
  to skip; with the keyboard, the arrow keys move five seconds and Home and
  End go to the start and the end. Press again to pause; the position stays.
  At the end the row is at rest again and says how long the file is. Nothing
  in the row moves between these states.
- **One at a time.** Starting a file pauses any other audio in the console,
  voice notes included. Leaving the conversation stops it. It plays on while
  the phone is locked where the browser allows that, and the lock screen shows
  its title.
- **Where the sound comes from.** The console keeps its own copy of an agent's
  MP3, M4A, AAC, WAV, Ogg, WebM and FLAC files, up to 20 MiB each, and plays
  it by its address, so a long file starts before it has all arrived and
  still plays while the agent is stopped. The copy is made just after the
  answer arrives, and an open console learns its address then; until then,
  and for a copy that cannot be read, the whole file is read through the
  agent first and then played. The agent names `.mp3`, `.m4a`, `.aac`, `.wav`,
  `.ogg`, `.oga`, `.opus` and `.flac` files as audio; a `.webm` file may be
  video, so it plays only when the agent names it `audio/webm`. A file
  published before this as an unnamed type stays a plain file row.
- **When it cannot be played.** A format this browser cannot play shows as the
  plain file row with “This browser can't play this audio. Download it to
  listen.” A file that could not be loaded says so under the row and keeps
  Play, to try again. Download and its own failures are as for every row.

The upload route serves the copy of an agent's audio with its own type, and
answers a `GET` for one range of bytes of any stored file, which is what lets
Safari play it. It is still sent as an attachment with `nosniff` and a
sandboxing policy, so opening its address downloads it and it can never run as
a page. Audio you sent is served as before, as an untyped download.

## PDFs

A PDF an answer places on a line of its own, an agent's PDF gathered below an
answer, and a PDF you sent (once the message is sent) are [file rows](#file-rows)
with page 1 as the sheet, in its own proportions, `PDF · 12 pages · 7 KB`,
**Open** and Download. Tapping page 1 opens it too. Inside a sentence or a
table cell a PDF is its underlined title, which opens it.

**Open** shows the whole PDF in the console's own reader, full screen on a
phone: every page below the one before, fitted to the width, with the page you
are on (`3 / 12`), zoom out and in, **Download** and Close. Escape closes it and
focus goes back where it was. Only pages near the view are drawn, and pages far
away are released, so a long PDF does not fill a phone's memory. Text can be
selected and is read by screen readers through pdf.js's text layer. There is no
search, form filling, links, printing, page thumbnails or annotations.

- **Loading.** Page 1 is fetched and drawn as the row comes within about 600px
  of the screen. In Lean data mode nothing is fetched until you tap the empty
  sheet, whose label is **Show page 1** and the size; the size is also in the
  row. **Open** counts as that tap. The row keeps its height when the page
  arrives, and the page count and proportions are remembered per file.
- **Where the bytes come from.** The console keeps its own copy of an agent's
  PDF, so it still opens while the agent is stopped; the agent's access is
  used only when there is no copy. A PDF you sent comes from the console's
  upload. `/content` stays a download; the console fetches the bytes and draws
  them itself and never uses the browser's own PDF viewer.
- **When it cannot be drawn.** A locked or damaged PDF, or one pdf.js cannot
  read, and any PDF while the renderer cannot be loaded, shows as the plain
  file row: a blank sheet and Download, without **Open**. If the reader fails
  after it opened, it says “Couldn't open this PDF.” with **Download**.
- **The renderer.** pdf.js is loaded the first time a PDF is shown and kept out
  of the service worker's precache. Its code, its worker, the character maps
  for Chinese, Japanese and Korean text, the standard fonts and the JavaScript
  decoders for JPEG 2000 and JBIG2 scans are served by the console from
  `/assets/pdf/` and cached on first use, so PDFs also draw offline after
  that. The console's policy is unchanged: it allows no WebAssembly, so pdf.js
  uses its JavaScript decoders and draws without colour profiles, and PDF
  scripts never run.

## Attachments use the browser device picker

The attachment button opens the native file picker on the device running the browser. It does not expose or browse the web-service host's filesystem.

In ordinary conversations with an updated local agent, choose **+ → Upload files**
for **any file type**, including files with no extension or unknown media type.
Attach up to **10 files**. Each file and the whole message can be up to **200 MiB**
(209,715,200 bytes), inclusive. You can send just the files. Wait for any
current response to finish before sending attachments.

The browser streams bytes to a staged upload with progress. Removing an unused
upload removes its stage. Abandoned stages expire after 24 hours. Staging is
shared across conversations (256 MiB, 100 files, four concurrent uploads);
each upload has a five-minute request limit and a 30-second idle timeout.
If another message is transferring large or unfamiliar files to an agent, wait
for the transfer to finish and retry. A successful send keeps a copy with the
conversation, even after archival, and another in the agent's attachment storage.
Allow disk space for both copies.

If you manually select a browser or **Use Computer**, the 15-second window to
confirm access includes the time the agent spends preparing the files.
If that takes too long, the console stops the transfer and fails the message
rather than running it without the selected access. Send the files first
without the manual selection, then select access for a follow-up message.

The agent receives a safe filename and the actual bytes on disk. Large files
(over 20 MiB) and unknown formats are downloads, not previews or new model
input formats. The model gets a file reference rather than the contents;
working with a particular format still depends on the agent's available tools
and permissions. Supported small text files can contribute a bounded excerpt.
The console recognizes common media aliases such as Safari's `audio/x-m4a`.
Older attachment-capable agents keep their supported types, 20 MiB per file
and 64 MiB total. Update the agent to lift those restrictions.

For a pending recorded message, the browser keeps recordings and smaller files
within the existing device budget. Large companions are recovered by staged
ID only. If a staged file expires before sending, reselect it in a new draft.

For supported images up to 20 MiB, images are shown rather than filed, and carry no chrome at all: a `png`, `jpeg`, `gif`, or `webp` attachment renders as the picture itself, with no filename, media type, size, or download button beside it. Several in one message share a single row that scrolls sideways rather than reflowing, each cropped to a common height. Selecting one opens it full size, uncropped, with paging, a counter, and a download action — that is where the whole image and its file live. Other file types are a [file row](#file-rows) once sent, and a compact chip while they wait in the composer. `svg` is never rendered inline: it is active content, so it stays a download.

An image whose bytes cannot be shown — no durable copy and a failed or unverifiable fetch — falls back to its ordinary file row, keeping the download and **Refresh access** actions. If the console cannot show you the picture, it still hands you the file.

Telegram's optional audio transcription is adapter-specific and is not reused here. Choosing an audio file does not automatically transcribe it.

Older running agents that do not advertise attachment support remain usable for text chat, but the upload control is disabled for them rather than sending a request they cannot interpret.

## Storage schema

The web state database is at schema 25. Schema 9 added the `message_search` FTS5
index and the triggers that maintain it, backfilled from existing messages on
first open. Schema 10 added an `origin` column to `attachments`, distinguishing a
file the operator uploaded from the console's own durable copy of an image the
agent generated. Schemas 11 through 17 carried per-conversation run overrides,
the provider summary an agent advertises, host wake delivery receipts, and
discovery presence. Schema 18 adds `messages.seq`, the per-message write counter
a console compares against to tell the next delta from one it missed; existing
rows start at 0, which is exactly what a browser that has never seen a delta
holds. An earlier build numbered that column 17, so 18 also repairs that shape
without resetting sequence values already assigned. Schema 19 suppresses silent
cron projections at the storage read boundary. Schema 20 added the live agent's
provider-auth capability column so Agent settings receives it through
the same bootstrap projection as the rest of the agent summary. Schema 21 adds
the requested model and effort plus bounded runtime routing evidence to each
turn, so fallback attribution remains visible after reload. These migrations are
additive and transactional. Schema 22 adds the nullable
`live_inputs.dispatch_started_at` marker. The service commits that
marker before crossing the operator dispatch boundary: unmarked offers recover
as queued, while marked offers recover as terminal uncertainty and cannot be
promoted into an automatic next turn. Existing offered rows migrate with a NULL
marker, so their earlier dispatch history remains ambiguous. Schema 23 adds the
`web_submissions` idempotency ledger with payload digest, admitted kind,
turn/message/input associations, and durable product rejection reason. The
ledger survives archive and is removed only with permanent thread deletion.
Schema 24 adds two read-path indexes, `turns_by_thread_started` on
`turns(thread_id, started_at)` and `messages_by_turn` on `messages(turn_id)`,
so the per-thread run-state lookup behind the conversation list, bootstrap and
conversation detail no longer scans every turn and message of a long history.
The migration creates nothing else and changes no rows; on a store with a few
hundred conversations it completes in well under a second on first open.
Schema 25 adds `cron_reply_operations`, the durable owner of one terminal-run
Reply's immutable bounded snapshot, canonical import identity, pending
settlement, completion, failure, and deletion tombstone. It permits explicit
same-operation recovery without startup replay and prevents a late response
from exposing or resurrecting a deleted conversation. Back up the database
before upgrading. A schema-24 `@mono-agent/web` binary refuses the schema-25
database rather than reading it incorrectly; rollback requires restoring that
compatible pre-upgrade backup and therefore loses subsequent writes.

## Local state and reset

The service keeps its owner-private SQLite store, settings, notification idempotency ledger, VAPID private key, push subscriptions/outbox, upload stages, durable copies of generated images, logs, and live notification-ingress record under `~/.mono-agent/web/`. Stored messages, quote metadata, attachment metadata, revisions, run state, and pinned agents are local to this computer and independent from the agents' provider-side sessions. The browser also keeps a copy of its own in IndexedDB on that origin: the last eight conversations' transcripts, one listing row per agent view it has opened, and a snapshot of the agent list with the console's host identity, upload limits and push application key. That is what lets a cold start draw before the first request answers. **Settings → This browser → Data & cache → Clear cache…** removes the saved cache after confirmation. Close other console tabs first so they don’t save their copies again. Clearing that origin's site data also removes the cache. Listing rows in particular are removed by nothing else, because ordinary use only ever adds to them. The service's own store is unaffected either way. That store is versioned (`mono-agent-web`, version 2) and every row records which tab wrote it, so a tab sweeps only its own rows and two open tabs cannot delete the conversation the other one is live in. It is bounded once per page load, as it is read: rows more than thirty days older than the newest row are dropped, conversations beyond the newest 24 are dropped oldest first, and listing rows belonging to agents no longer in the discovered fleet go with them. Nothing restored from the device is treated as current — a restored transcript draws immediately and stays marked stale until an ordinary conditional read confirms it — and a database written under a different console host identity is cleared rather than read. No capability URL is ever written to it, which is why a restored picture asks for access again before it can be shown. One thing **Clear cache…** cannot reach: reply-attachment bytes are served with a short private `max-age`, so the browser's own HTTP cache may still hold a copy on disk after the capability that fetched it has expired. That is the browser's private cache rather than console state, and clearing that origin's site data removes it. The unread marker is device-local in the same store: one revision number per conversation, recording what this browser has seen, written beside the console metadata and removed by **Clear cache…** and by clearing that origin's site data. Nothing about it reaches the service, and another browser signed in to the same console keeps its own. The selected data mode, notification opt-in, opaque subscription id, one-way endpoint digest, and unsent composer text (`mono-agent.web.composer-drafts`, see [Unsent composer text](#unsent-composer-text)) are intentionally browser-origin-local and are removed when that origin's site data is cleared. Raw push endpoints and key material are never stored in browser preferences.

Durable copies of generated images are retained for as long as their conversation
is, with no size ceiling and no expiry — that is what makes an image you generated
last month still open today. They are bound to the message that produced them, so
**deleting the conversation reclaims them**, both the rows and the bytes on disk,
through the same path that reclaims uploaded files. A console that generates many
images will grow `~/.mono-agent/web/uploads` accordingly; deleting conversations
is the way to reclaim that space.

Managed stdout/stderr live at `logs/web.out.log` and `logs/web.err.log`.
Each active file and retained `.1`, `.2`, and `.3` generation is capped at
5 MiB after maintenance. `mono-agent web logs` reads only the active names, and
`--follow` uses `tail -F` so it reopens them after rotation; there is no
historical selector. `log-monitor-status.json` records the worker's bounded
wake-only observation, while `log-maintenance-status.json` records the helper's
last phase, refusal, or failure. `service.json`, `tailscale-serve.json`, and the
durable rotation intent complete the lifecycle evidence in this owner-private
tree. The two LaunchAgent plists remain under `~/Library/LaunchAgents/`.

The managed worker never rotates its open files or exits with a special rollover
code. `com.mono-agent-web-maintenance` is the only rotation authority. It runs
at login and at one deterministic hourly minute, with deterministic pre-import
dispersion, and restarts the service only after proving the writer stopped.
That restart can interrupt in-flight turns and SSE streams; the next projection
marks an unfinished turn interrupted. Safe oversize logs awaiting the next pass
appear as `due` in `mono-agent web status` without making a healthy service
nonzero. A missing or stale helper, unsafe inventory, refused legacy artifact,
failed pass, or abandoned durable intent remains nonzero. A recoverable proven
intent names `mono-agent web restart`; an unproven `stopping` intent or one tied
to an older main-plist identity instead names `mono-agent web stop` followed by
`mono-agent web start`. Stop clears that stale authority only after both jobs
are proven down.

There is no per-message delete. Ordinary threads and tombstoned cron channels can be deleted only after archival; configured cron channels cannot be deleted. To intentionally erase the whole console store, stop the service and use the explicit two-part confirmation:

```bash
mono-agent web reset --all --yes
```

Reset first requires both the web worker and maintenance helper stopped and both
plist files absent, then takes their shared web lifecycle lock. It removes the
web console's conversations, cron projection, notification ledger and stale ingress record,
VAPID identity, push subscriptions/outbox, committed uploads, staged uploads,
console time history, and server settings, including agent pins. It does not clear browser-local
preferences such as the notification opt-in, and it does not
remove an agent's config, durable conversation history, memory, or recorded run
artifacts, or agent-owned `.mono-agent/cron-control-v1/` runtime overrides,
audit, and idempotency state. After reset, browsers reconcile the missing or
rotated application-server key and subscribe again when permission permits;
cron channels rebuild from the running agents.

Large tool outputs (over 8,192 characters, such as long command logs or image
reads) are stored compressed in `tool-payloads.sqlite` next to `state.sqlite`.
Conversations keep a preview, and expanding a tool call loads the whole body.
After upgrading, a background pass moves older outputs out of the database.
To shrink `state.sqlite` afterwards, stop the service and run:

```bash
mono-agent web compact --dry-run   # sizes and free-space check only
mono-agent web compact
```

Compaction requires the same stopped service and lifecycle lock as reset. It
refuses when the volume cannot hold a temporary copy of the database. The dry
run changes nothing on disk; its space figure is an initial estimate, and the
real run checks again after moving payloads. Do not open `state.sqlite` with
other SQLite tools while compaction runs. Back up both SQLite files together,
with the service stopped. Very large older messages become readable to
`ReadConversation` once their tool payloads have moved out.

## Current scope

The web console covers discovery, configurable console identity, curated host themes, persistent multi-conversation chat, first-class cron channels, marked webhook notification conversations, structured `AskUser` forms, quoting, durable Web Push with a page-notification fallback, model/effort selection, streamed reasoning and tools, internal telemetry-backed context usage, cancellation, and attachments. It is responsive down to narrow phone widths and installable as a console-named PWA when served from a secure browser context.

Recorded-run and resolved-configuration inspection remain available as bounded offline commands:

```bash
mono-agent runs list
mono-agent runs show <run-id>
mono-agent config
```

To change an agent, edit `mono-agent.config.json` or `IDENTITY.md`, run
`mono-agent validate`, restart the agent, and return to the web console.

## Session Recorder removed

The `mono-agent sessions` command that launched the read-only Session Recorder was removed. Use `mono-agent runs list|show` for bounded offline diagnostics or `mono-agent web` for live operation.

`@mono-agent/session-web`, the read-only `live` event relay, and their config/env surface have also been removed. `MONO_AGENT_WEB_AUTH_TOKEN` is no longer read by any code. See the [deprecation tracker](/reference/deprecations/#removed-surfaces).

## Related

- [CLI command reference](/observability/cli-reference/#web) — lifecycle and flags.
- [Operator stream endpoint](/channels/tui/) — the default-on agent endpoint used for web chat.
- [Sessions and concurrency](/runtime/sessions-concurrency/) — how web threads map to harness conversations and provider sessions.
