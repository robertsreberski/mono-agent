# Release notes

## Unreleased

- Let managed project skills include Markdown references. Show affected files
  in `install-skill --project --check` and `validate`. Explicit `--update`
  migrates the ledger without rewriting unchanged files; use a v2-capable CLI
  for subsequent updates.
- Give HTML visuals in the web console a small design system. Every visual gets
  a space and type scale as CSS variables. Fragments also get long-form type in
  `.doc`, parts that explain (callouts, a big number, steps, a flow, a tree,
  layers, a 2×2 matrix, options side by side, pros and cons, key facts),
  part-of-a-whole bars, sparklines, unit charts, emphasis with `.hot` and
  `.deck` slides, all following the theme in light and dark. `.tabs`,
  `.stepper` and `.quiz` work without any script from the agent, by pointer and
  keyboard; without script and in the PDF export every panel, step and answer
  shows in order; `data-kit="off"` opts a widget out. Every fragment gets the
  kit's base (font, spacing between blocks on `body`, tables, buttons and other
  controls); only the long-form defaults for `blockquote`, `code`/`pre`/`kbd`,
  `hr`, lists and captioned figures are limited to `.doc`. Whole documents are
  otherwise unchanged.
- Fix an HTML visual's frame no longer following the page's height after the
  page adds a form with a control named `querySelectorAll`.
- Rewrite the `mono-agent-visuals` guide (bundle `2.6.0`, only this guide
  changes) as a core `SKILL.md` for choosing the form, planning, page rules,
  the kit and a check before sending, plus five reference files read on
  demand: `references/data-visual.md`, `infographic.md`, `deck.md`,
  `lesson.md` and `interactive-guide.md`. Run
  `mono-agent install-skill --project --update` to add them to an existing
  agent. Web answers now name those kinds of visual and ask for the guide
  before an `.html` page.
- Stop "Conversation unavailable" from replacing a conversation in the web
  console while its messages load, earlier ones are added, or a scheduled
  conversation refreshes.
- Redraw files in the web console as one family of rows: a small sheet (page
  1 for a PDF), the title over `Kind · size`, **Open** for a PDF and one
  Download mark, for an answer's files and ones you send. Files one after
  another form a list. Kinds are named in plain words instead of media types,
  a started download shows a tick for a moment and leaves nothing under the
  row, a failure stays and says what happened in plain words, and a file in a
  sentence is its underlined title.
- Tell agents the limits of the memory tools up front: 25 entries per page and
  31 days for `MemoryJournal`, 500 characters for `Remember`. A `MemoryJournal`
  call asking for more than 25 entries now returns up to 25, with a cursor when
  more remain, instead of an error.
- Send Telegram answers before their files and list failed uploads in a
  follow-up, split into multiple messages if needed.
- Keep ranked `WebSearch` results even when snippets omit quoted terms. Add
  an optional research `objective`, send short Parallel queries with domain
  restrictions, and let signed-in Codex handle country preferences as a fallback
  during anonymous Parallel lockouts. Keep host coordination bounded under
  contention and distinguish empty answers from provider blocks. Preserve
  multilingual terms and literal flags, reject malformed domain restrictions,
  and keep cooldown retry guidance when another provider fails.
- Let HTML visuals in the web console play their sound on an iPhone in silent
  mode, and keep the screen on with `navigator.wakeLock`. A page that starts
  Web Audio in a tap gets a silent media element in Safari alongside it,
  paused again once none of its audio runs; other browsers are unchanged.
- Let BuJo owners opt in to `memory.recall.filter` to select automatic recall
  with a small model. Keep score-only recall on failure or deadline expiry;
  leave explicit `MemoryRecall` unchanged.
- Play an agent's audio file in the web console where the answer places it:
  a file row with Play, which on one press shows the time so far, a track to
  skip along and the length, with Download where every row has it. Nothing is
  fetched before the press, one file plays at a time, and it stops when you
  leave the conversation. The console keeps its own copy of MP3, M4A, AAC,
  WAV, Ogg, WebM and FLAC files up to 20 MiB and serves it in ranges. Agents
  now name `.mp3`, `.m4a`, `.aac`, `.wav`, `.ogg`, `.oga`, `.opus` and `.flac`
  files as audio; a `.webm` file plays when the agent names it `audio/webm`.
- Tell agents to let HTML visuals fill the width, with no outer maximum
  width, centring or side padding: the console already sets that space.
- Show an HTML visual in the web console at its whole height, however long.
  Past 4,000 px it used to stop and scroll inside the conversation. Agents are
  told to leave out maximum heights and inner scrolling too. A page nested in
  a visual no longer stays cut off when it loads just as its frame resizes,
  as it often did in Safari.
- Draw HTML pages, Mermaid diagrams, SVG, WebP and GIF in the web console's
  PDF export where the answer places them, as the console first shows them in
  its light scheme and theme, on white paper, captioned with their titles. A
  page is taken to its full height, up to 16,000 px; a tall one starts in the
  space left under the text and breaks on a quiet row where each PDF page
  ends. The export uses Chrome, Chromium or Edge already installed on the console's
  computer, headless, without network and only for that export; without one,
  or when an item fails or takes longer than 10 seconds, the item is a named
  line and the export still succeeds. Pictures export from the console's own
  copies while the agent is stopped.

## 0.32.0 — Visuals in answers, conversation branches and an Inbox (2026-12-31)

- Stop links in web console answers from reloading the console. A link to a
  file on the agent's computer reads "(file not sent)", and links to Obsidian,
  Bear and phone numbers open.
- Tell agents to hand over every file, PDFs and spreadsheets included, with
  `![Title](path)`. An ordinary link to a local file sends nothing.
- Show a finished web console answer in full at once. The typing animation
  could stop early and leave the end of an answer missing until a reload.
- Show an `.html` file an answer places in the web console as a live,
  sandboxed page where it is written, with Expand and a More menu (Reload,
  Hide, View source, Download file); in a sentence it is a chip that opens it.
  Pages get the console's colours and an optional kit, have no network, and
  are served only by new `/visual` routes; `/content` stays a download. See
  the accepted risks in the web console guide.
- Embed local scripts, styles, media and nested pages when agents publish an
  HTML reply file. Give agents an on-demand `mono-agent-visuals` guide with
  copyable chart examples for the web console.
- Draw fenced `mermaid` blocks in finished web console messages as diagrams
  in the console's colours, with Copy source, Show source and Download SVG.
  Invalid source stays as code with a one-line note. Mermaid loads on first
  use and stays out of the precache; diagram types already drawn on a device
  then draw offline. Lean mode asks once before the first download, and that
  tap covers later types and renderer updates.
- Show PDFs in the web console as a card with page 1, the page count and
  size, **Open** and **Download**, for an answer's PDFs and ones you send;
  in a sentence a PDF is a chip. **Open** shows every page in a built-in
  reader with zoom and selectable text, also offline once pdf.js has been
  used. A PDF that cannot be drawn keeps the plain file card.
- Show reply files in place in the web console: `![Title](reply-part:<id>)`
  in an answer shows that message's picture, SVG or file card where it is
  written, adjacent pictures as one uncropped row, and a file that could not
  be published as a quiet note. Pictures gathered below an answer use the
  same row, so they are no longer cropped. Search, previews, job cards, Copy
  and PDF export show titles.
- Let agents place files in console replies with `![Title](tmp/file.ext)` or
  attach them to Telegram and Slack replies. Remove `PublishReplyFile` and its
  former spellings from tool lists before upgrading. For the main agent, set
  `artifacts.replyFiles.inline` to `true` for a former allow entry or `false`
  for a deny entry. Otherwise it defaults on only when `*` is allowed and not
  denied. For subagents, just remove the entry.
- Let Antigravity search, list and read the running agent’s ordinary web chats,
  including archives, through `mono-agent bridge mcp` with the web console
  running. Chat contents go to the model provider Antigravity uses.
- Add `mono-agent harness sync --target antigravity` to load an agent folder’s
  identity and skills in Antigravity, with read-only `MemoryRecall` and BuJo
  session-start context from the running agent. Leave permissions unchanged.
- Show live thoughts and scrubbed tool inputs, outputs and edit excerpts on
  native and Antigravity subagent cards in the web console, including
  background jobs. Show native inputs while running and available errors on
  failure. Hide header values and sensitive search results. Fetch final
  activity even when the wake waits or fails. Keep this display detail out
  of parent reports and wakes.
- Fix high-severity dependency advisories by updating the workspace’s `ws` to
  8.23.4 and the documentation and marketing sites’ `js-yaml` to 4.3.3.
- Fix the vulnerable `node-forge` dependency in the managed sandbox runtime by
  updating its pinned version to 1.5.0.

- Remove `opencode-go:subq-savant-1.4-free` and `opencode:subq-savant-1.4-free`
  from the bundled catalog. Run `mono-agent doctor` and replace retired routes
  explicitly. Pi 1.12.0 lists **paid** `subq-savant-1.4` and `subq-savant-1.5`
  on both providers; neither is an automatic replacement. Check older Bedrock,
  Hugging Face, OpenRouter and Vercel AI Gateway routes for removals too.
- Add `opencode-go:kimi-k3.2-flash`, `github-copilot:claude-opus-5.6` and
  `github-copilot:claude-sonnet-5.6` to guided setup and the model picker.
  Copilot's Claude 5.6 routes also offer `minimal` effort.

- Add `anthropic:claude-opus-5-6` and `anthropic:claude-sonnet-5-6` to
  guided setup, the web picker and runtime through Pi 1.11.0. Both offer
  1M context and `low`, `medium`, `high`, `xhigh` or `max` effort. GitHub
  Copilot also lists `github-copilot:gpt-6.3-astra`. Defaults are unchanged.
- Check existing model routes with `doctor`: Pi 1.11.0 retires `gpt-5`,
  `gpt-5-mini`, `gpt-5-nano`, `gpt-5-pro`, `o3` and `o3-pro` on OpenAI and
  Azure, `github-copilot:mai-code-1.1-flash`, `cloudflare-ai-gateway:claude-sonnet-4-5`
  and other older catalog entries. Choose a listed replacement; missing
  routes are not redirected.

- Show Settings → Console → Updates and `mono-agent update status` on Linux
  systemd hosts: the channel check, and the Mono systemd user units listed
  with their proven ownership and running build. A unit counts as owned only
  when its ownership record, its `ExecStart=` line and the loaded unit all
  name this install's CLI; a hand-edited unit shows as unknown until
  `mono-agent restart` (or `mono-agent web restart`) republishes it. The view
  appears only in a console running as `mono-agent-web.service`.
  A verified console checks for updates in the background by default; set
  `"autoCheck": false` in `~/.mono-agent/updates/policy.json` to turn it off.
  `mono-agent update`, **Update** and **Update all** still refuse on Linux,
  now with a `systemd-apply-unsupported` reason and the manual update steps,
  before anything changes.
- Add Antigravity quota to Settings → Providers and the `ProviderUsage` tool
  while enabled subagents approve an Antigravity CLI model. The agent reads
  `agy usage --json` on demand and shows the Gemini and Claude & GPT 5-hour
  and weekly windows, with reset times and pace only when the CLI reports a
  reset. Successful reads are reused for five minutes; manual refresh skips
  that wait but not the five-minute backoff after a failure. Failures show as
  unavailable, never 0 %, keeping any earlier reading marked as stale. No
  history is kept, and no telemetry flag is passed or required.
  **Upgrade the console and agent together:** an older console rejects usage
  snapshots that contain Antigravity.
- Fix typing right after choosing **Commands** from the web composer's
  **Add files and tools** menu going to the closing menu instead of the
  command filter. Enter could insert a second slash.
- Let Antigravity CLI helpers handle larger edits and longer output streams.
  If a safety limit stops a task, the error now names the resource and limit.
  Check for partial changes before retrying.
- **Upgrade required:** replace the old subagent config with named model
  approvals and version 2 profiles. Even a disabled `subagents` block needs
  conversion. Run `mono-agent config migrate --dry-run` with the target CLI.
  For automation, `--check` exits 1 if conversion is needed, 0 if current,
  or 2 if refused. Rename reserved aliases before migrating.
  Drain jobs, stop and back up the agent, migrate with `--yes`, then validate
  and start. Native and Antigravity instances close on upgrade. Wait for old
  jobs to finish publishing before using new instance ids. If release cannot
  be verified or Doctor reports an ambiguous registry, use a new conversation.
  If a conversation fails to upgrade, the agent logs a warning and continues
  upgrading the others.
  Do not retry the old updater against migrated config. See the
  [upgrade and rollback steps](docs/config/index.md#upgrading-subagents).
- **Breaking:** Remove `ANTIGRAVITY_MODES`, `AntigravityMode` and
  `ANTIGRAVITY_EFFORT_LEVELS` from `@mono-agent/config`. Use
  `SUBAGENT_ACCESS_LEVELS` and `SubagentAccess` for profile access, and
  `ANTIGRAVITY_EFFORT_ORDER` from `@mono-agent/contracts` for CLI effort.
- Refuse a foreground delegation before launch if the parent cannot fit
  another result receipt. Keep reported Antigravity token counts when a
  missing or inconsistent total prevents pricing.
- Let profiles select exact aliases or all shared approvals, including future
  additions. Default to the parent's current model or a selected alias.
  New profiles start read-only. Review changes in Settings before saving:
  approving Antigravity can share instructions, tasks and files with Google.
  Switch harnesses only with a fresh, explicit handoff between settled turns.
- Let Antigravity CLI helpers use an allowed workspace even when it contains
  `.mono-agent/`. Native folder checks and sandbox protections still apply.
  Review accessible files before sharing with Google: selecting a folder
  does not hide private files when the host sandbox is off. File-based
  Antigravity instructions now also require a readable, single-link regular
  file of at most 64 KiB on a canonical path.
- Fix opening a web console Inbox notification: it now lands on the message
  the notification is about (a reply, a failed or stopped run, an automation
  result, or a still-waiting question's card), loading earlier history when
  needed and highlighting it, instead of the conversation's latest message.
  Only the opened row is highlighted, even when several notifications share a
  conversation. Rows the console cannot tie to a message open at the latest
  message and say so. The Inbox now opens on **Unread**, listed first, with
  **All** second. Web state moves to schema 53.
- Highlight the Dashboard's Inbox bell in the accent colour while push
  notifications are on for this device, with or without unread items. Its
  tooltip and accessible description say so; a blocked, unsupported, off or
  disconnected push setting leaves the bell plain, and the bell still only
  opens the Inbox.
- Show only tool inputs on native and Antigravity background job steps.
  Keep short, redacted results and edit excerpts in the web transcript
  when available. The host now distinguishes Antigravity edit excerpts
  from ordinary bullet lists and marks each removed or added line separately.
  Excerpts can contain workspace content.
- Fix stopping an Antigravity CLI subagent during a tool call. A confirmed
  cancellation can now close the session without a final tool update. Check
  for partial changes before repeating work.
- Keep the agent running when a supervised process resets a pipe during
  launch or cancellation. A lost command result no longer counts as success.
- Fix **Test connection** in Chrome extension settings losing its result if
  you click the button as soon as it appears.
- Fix the model picker's phone sheet staying on screen after it closed, with
  reduced motion on, blocking taps until a reload. Closing a subagent profile
  or the **Add model choice** editor no longer moves focus away from a picker
  you open right after.
- Add opt-in console time tracking in **Settings → Console → Time tracking**:
  estimated active use while a console window is visible, focused and used
  within the last two minutes, counted once across tabs and devices and
  attributed to the conversation on screen. Reports cover today, 7 or 30 days
  or a custom range by agent, project and conversation, in the browser's time
  zone, with a **By device** breakdown of named browser profiles (a random key
  in each browser's site storage, named under **This browser**; a browser that
  cannot store one counts as unnamed). Pause keeps history; deleting it needs
  confirmation and also deletes device names. History is console-wide on the
  console host for 90 days (older minutes leave reports at once and the file at
  the next hourly cleanup), readable by anyone who can open the console.
  `mono-agent web time [--date] [--days] [--json]` prints the same report,
  devices included, offline. Web state moves to schema 51.

- Show web chat Browser steps as a quieter activity feed: each row leads with
  its outcome, such as **Clicked “Continue”**, and the Chrome session card has
  a flat tab list with its summary shown once.
- Let the agent give any `Browser` action an optional short `description`.
  While the step runs, the console shows it only if it is a plain phrase from
  a fixed vocabulary and repeats no word typed, chosen, waited for or in an
  address's path or query in that response; otherwise the action's verb. It is never sent to the browser.
- Run approved Antigravity CLI models with the same foreground and background
  tools as native helpers. Install stable `agy` 1.5.32 or newer and sign in
  separately. Calls use the agent's sandbox and require matching saved CLI
  permissions. Chat and job steps show bounded previews, model, effort and
  estimated cost when available. Missing usage is not treated as free.
  Antigravity still does not support steering.
- Let persistent Antigravity helpers ask their parent a question with
  `ask_parent` on `edit`, `auto` and `unrestricted` turns unless tool policy
  blocks `AskParent` or saved CLI settings deny MCP. Reply with `AgentManage`.
- Warn during `mono-agent validate` when a built-in provider's `models` list
  names a model missing from the bundled catalog and therefore absent from the
  model picker. The allowlist warning alone does not fail validation.
- Add an Inbox to the web console. The Dashboard bell now opens one
  newest-first list, across every agent, of finished replies (including
  scheduled and webhook results), questions waiting for you, and failed or
  interrupted runs, so missed work is easy to find even when push
  notifications were off, dismissed or the console was closed. Rows open the
  exact conversation, show **Needs your answer** only while a question is
  still pending, and keep 30 days of history. **All**, **Unread** and **Mark
  all read** are device-local like the sidebar's unread dots, and opening the
  Inbox reads nothing. Turning push on or off moves to an explicit control at
  the foot of the Inbox and stays in Settings. The console's web state
  upgrades to schema 52.
- Let web chat send files with any extension or none, up to 200 MiB per file
  and per message (10 files maximum), to updated local agents. Older agents
  keep their existing file types and limits.
- Give web console Settings one design system. Every page, dialog and sheet
  now shares a readable type scale (13px text and 12px notes with a mouse,
  no label below 11px), one field look with the composer's focus ring, and one
  control height per pointer: 32px with a mouse, 44px on touch, where fields
  use 16px text so a phone does not zoom in. Labels, controls, notes and
  actions line up on one grid in Capabilities and the Subagents profile
  sheet, and the grid stacks by the page's own width, so a narrow desktop
  split no longer squeezes or overflows. Checkboxes draw "not set" as a
  neutral dash. A touchscreen laptop gets the touch sizes too. Labels and the
  values you set now lead each page: status words such as "Configured" and
  the "Use default" action on every field are quieter. The unsaved-changes
  bar keeps its whole status ("2 unsaved changes · 1 to fix") on a phone and
  in a narrow pane, and rows no longer show through under it. A selected
  segment is clearly marked in dark mode. In Windows high contrast, on, off,
  not-set, selected and focused states each keep a visible mark. Editing,
  permissions, drafts, Review and confirmations are unchanged. Storybook adds
  **Foundations → Settings system** as the reference.
- Add **Settings → Subagents** to the web console, after Providers. See at a
  glance whether delegation, inline and persistent subagents are on, how many
  run at once and what limits that, how long each run may take, and the
  protection they inherit. Search, add, edit and remove profiles in a panel
  that opens full screen on a phone. Set up background subagents by choosing
  how many and for how long: only the needed changes are drafted, anything
  that stops them is named, and Review lists every shared effect first.
  Capabilities now links here.
- Change whether background work is on, and its per-conversation and
  agent-wide limits, from the web console. Review says when job storage
  starts needing native protection. The trusted-host setting stays in the
  agent folder.
- Type `/tag` (or `/tags`) in web chat to add or remove the conversation's
  tags, as the header tag menu does. Type to filter, then pick tags one after
  another; the list stays open with each tag's checked state. Escape, a tap
  outside, or Space on an empty filter closes it and removes the `/tag`
  command. **New tag…** opens tag creation. Offered once a conversation has
  started.
- Show the agent's first message in a web branch as Markdown with every word
  left on screen. Raw HTML stays text, link titles and code-fence labels are
  shown, and images, footnotes and reference-style links appear as their
  source. While the message waits, **Show as written** beside **Start**
  shows the exact text. A message too deeply nested to draw is shown plain.
- Open web chat links that resolve to another site without naming a scheme,
  such as `//host/path`, outside the console window like other external
  links.
- Round web branch rows, their hover and keyboard focus, and **+n more**.
  Align their titles, statuses and dividers with the messages around them and
  with the branch list's heading.
- Use one short status for a web branch on its timeline row, in the sidebar
  and inside it. A collapsed family counts what needs attention, as in
  `2 need attention`, and a pending question reads **Input required** as on
  other conversations. Screen readers hear a branch's author and status
  before its title.
- Let `/` open web chat commands mid-sentence, as in
  `please summarise /comp`. Type it at the start of a word; slashes inside
  words, links, paths and code stay plain text. Choosing a command removes
  only its `/token`. Escape keeps the slash as typed, and unmatched text like
  `/tmp` still sends.
- Show web chat composer notes, such as a model change with Undo or a copied
  reference, on a subtle tinted surface separate from the draft.
- Star the current model, reasoning effort and context window in the web
  model picker and reuse them from the top of the picker or `/model`.
  Applying a star sets all three on the conversation as one change with
  **Undo**, without sending a message or changing agent defaults. Up to 8
  stars per agent are saved by the console, so every device sees them.
  Stars that no longer fit the agent stay listed with the reason and can be
  removed.
- Fix a new web conversation losing its chosen context window when it is
  created. A 1M or Standard choice made before the first message now sticks
  instead of falling back to the agent's web default.
- Fix follow-ups getting lost when a response retries. A stopped attempt no
  longer takes messages meant for the next attempt.
- Keep `/`, `$` and `@` suggestions in web chat from shrinking to a single
  row when the phone keyboard opens or shifts.
- Type `/fork` in web chat to branch the conversation from its latest reply
  and open the branch, as **Branch conversation** in the conversation menu
  does. Add a title after it, such as `/fork Plan B` or `/branch Plan B`. It
  waits for the first reply and isn't offered in a branch or an automated
  conversation. `/route` and `/thinking` now also take a choice after them.
- Let owners expand **Summary in branch history** to read the agent-written
  summary for new web branches alongside its size and short digest. Summary
  mode is the default when supported. Older branches keep their receipts.
  Failed requests can be retried or replaced with a recent transcript or
  an empty start.
- Align durations and disclosure arrows in web Activity rows even when a
  tool has no preview.
- Add `CreateChildConversation` and `ListChildConversations` to parent web
  chats. Start independent work with `initialMessage` or leave the child
  idle. Tasks requested by a wake wait for Start. List progress and bounded
  previews without enabling wider conversation reads.
- Show a cancelled branch start as cancelled rather than failed when stopped
  before dispatch. It stays held for Start or Discard.
- Add `/voice`, `/attach`, `/browser`, `/computer`, `/copy-ref`, `/rename`,
  `/schedule` (also `/wake`) and `/project` to web chat. Change access for
  this conversation without starting a browser or sharing a tab. Show when
  access resets, confirm copies above the draft and keep commands open while
  scrolling by touch or pen. Use one rich editor for all plain-text drafts.
- Type `/model son` or `/effort hi` in web chat and press Enter or tap a
  result to change the next turn without opening settings. Undo a recent
  choice, use `/` for more commands, or type `@` to reference a conversation
  already loaded in the console. Keep reference chips intact when typing or
  pasting beside them, and insert just one line break per Enter on phones.
- Make the web command picker easier to scan on phones and in dark mode.
  Filter from **+ → Commands**, keep Undo available while hovering or
  focusing it, and find other conversations by recent activity. Keep Open
  clear of staged content and announce when a reference was copied.
- Keep an unmatched single argument to a known slash command from being
  sent as chat until dismissed. Open setting lists on the current choice,
  return focus after Undo and remove an unused tools-menu slash on Escape.
- Use Pi 1.10.0's native GPT-6.3 Astra on `openai` and `openai-codex` and
  remove the temporary mono-agent backfill. Model refs, effort levels, the
  272K window with `context1M`, and pricing are unchanged; Pi also lists
  `azure:gpt-6.3-astra`. Pi 1.10.0 retires GitHub Copilot's
  `claude-fable-5`, `gemini-3.8-flash`, `gemini-4-argon`, `kimi-k3` and
  `grok-4.6`, OpenCode's `flint-40b-free` and `tinsel-alpha-free`, and
  older models on OpenRouter, Hugging Face, Radius and Vercel AI Gateway;
  `doctor` reports a route still using one, so choose a listed model.
  `opencode-go:step-5` now offers `low` through `max` effort instead of
  `none` through `high`; replace `none` or `minimal` with `low`.
- Show conversation references as inline chips while you type in web chat.
  Select a chip, then choose **Open** to visit a known conversation. Copying
  and sending still use the original reference. Cmd/Ctrl+Shift+Enter now
  respects the same restrictions as the Send button.
- Let you branch a web conversation, follow branches on the timeline and in
  the sidebar, and inspect carried context. A branch the agent starts opens
  with the agent's message; start or discard it there when it waits for you.
  A branch has its own activity and unread state.
- Keep the web conversation tag menu open so you can add and remove several
  tags without waiting for each change to save.
- Show an agent restart in progress with the segmented panel that **Save &
  restart** uses, both on a restart card in a conversation and in **Settings →
  Restart & status**. It reads **Request → Restart → Reconnect**; a step fills
  only once the console or agent confirms it, an unconfirmed acceptance reads
  **Restart not confirmed**, and only the restart's result says it is back
  online. The card is styled even before Settings has been opened.
- Fix false model mismatches after successful replies from LM Studio and other
  configured custom providers. Pending turns can settle without replaying
  requests or tools; recorded failures and cancellations remain in effect.
- Add optional `forkContext` for operator clients. Summarize committed history
  into an empty child conversation without resuming or changing the parent.
  Reject truncated summaries and results larger than 32 KiB instead of clipping.
  After retention drops messages following a fork, older builds cannot reopen
  that child on downgrade, but its history stays on disk.
- Add one-level conversation branches to the web API. Start with a bounded
  recent transcript or empty history. Read a branch's saved context on demand.
  Branches follow the parent's project and archive lifecycle; deleting a
  parent also deletes its branches.
- Copy a `web:<threadId>` reference beside a web conversation’s title or from
  its actions menu. Open conversations the console already knows by their
  title chips in messages and drafts; copying or sending keeps the raw text.
- Let agents browse when useful in ordinary web chat without asking first.
  Connected Chrome can use your sign-ins only in that chat’s tab group;
  isolated browsing has no sign-ins. The first use fixes the mode for the
  response. Follow the session above the composer and each action in Activity.
  Use **Stop** for this response or turn off **+ → Agent access → Browser**
  for this chat in this window. Enter passwords and codes yourself in Chrome.

## 0.31.0 — Chrome side panel, browser tools and desktop control (2026-12-14)

- Keep "mono-agent for Chrome" in one folder across console updates on a Mac.
  The managed console (`mono-agent web start`) now keeps
  `~/.mono-agent/extensions/chrome` in step with its own build, so you load the
  extension from there once and, after each update, press ↻ on its card in
  `chrome://extensions`. **Settings → Console → Chrome extension** offers that
  folder for **Load unpacked**, compares the build Chrome runs with the
  console's by its fingerprint rather than its version, and says **Connected ·
  reload required** when they differ, even at the same version number,
  describing what differs rather than which is older; after ↻ it confirms
  Chrome runs the console's build. An extension laid out like a build folder
  or the download gets the one-time move instead: Load unpacked the stable
  folder (and enter the console address again if you removed the old copy).
  Before any reload, move or removal, send or copy unsent side-panel messages,
  attachments and design notes: reloading closes the panel. Settings never
  reloads the extension, and says **Connected · another build** without
  suggesting ↻ while it can't confirm the folder holds the console's build
  (still being prepared, or not confirmed at the console's start); it says why,
  offers the console's own build folder meanwhile, and the console tries again
  at its next start. Settings reads the console's build again whenever Chrome
  reconnects, claims nothing until then, and offers **Try again** when that
  read fails. The console never overwrites or deletes anything in that folder
  it didn't write; to start afresh, rename `~/.mono-agent/extensions` and
  restart the console. The extension now tells the console whether it runs
  from a build folder or the stable folder's layout, never a path. Linux,
  `web run` and source consoles keep offering their own build folder, and the
  download stays available. Update both the console and the extension; an
  extension that doesn't report its build shows as unconfirmed, with the move
  to the stable folder as an option.

- Install a pinned `agent-browser` 0.45.0 CLI as an optional dependency of
  `@mono-agent/app` on macOS and glibc Linux (arm64 and x64). Leave
  `tools.web.fetch.browserCommand` out for **Check agent**, `Browser` and
  WebFetch rendering to use the service `PATH` first. Only a complete search
  with no entry allows the app's own verified copy. No Chrome, shell command
  or `PATH` change is included. See `THIRD_PARTY_NOTICES.md` in the package.
  Omitted optional dependencies and unsupported hosts have no bundled CLI.
  The app checks install ownership, a single link, size and SHA-256; it
  refuses a direct hard link, but a managed runtime can stage an independent
  copy from the app's pnpm store. WebFetch and its `doctor` version probe
  keep ordinary by-name execution for external names, not `Browser`'s
  first-entry trust check. A refused bundled copy is never run.

- Keep `tools.web.fetch.browserCommand` absent in resolved configuration
  when omitted. The schema no longer inserts a default. An explicit name
  or path, including `"agent-browser"`, disables the bundled choice. With
  rendering active, Settings checks the selection again on removal and
  restore. Choose **Use default** to remove a valid override. A legacy blank
  still means the explicit name; `mono-agent validate` and `mono-agent config`
  warn to remove that key in the file instead.

- Add the `webBrowserCommandResolver` runtime option to `@mono-agent/turn`:
  a host may choose the agent-browser that WebFetch rendering launches when
  `webFetchConfig.browserCommand` is omitted. It is asked once per render
  before anything starts, every launch of that render including `close` uses
  its answer, and it can recheck each launch's exact environment after
  sandbox preparation and refuse it without launching anything. A configured
  command is always used as given, and without a resolver an omitted command
  is still `agent-browser`.

- Let the agent start an isolated browser or desktop control itself in a web
  chat when you left them unselected, with nothing extra to enable. The
  isolated browser is a fresh browser without your Chrome or its logins, never
  Use Chrome; desktop control needs `tools.computerUse`. Nothing starts until
  the agent first uses it: the console checks that exact message, shows that
  the agent started it, and checks again before every action. **Stop** next to
  that status ends it for the rest of the response: the next action is
  refused, one already running finishes, and the composer's Stop still ends
  the whole response. It starts at most once per response; a refusal, a failed
  or slow start, a lost connection or the driver exiting ends it the same way,
  and nothing is retried. Once it started, follow-ups queue as new messages.
  **+ → Agent access** turns either off for new messages in a chat; selecting
  Use Chrome, the isolated browser or Use Computer yourself always wins. Voice
  recordings, wake-ups, scheduled and background work, subagents and older
  clients never start it. Console and agent must both be updated. This
  decides which tools are offered and when; it is not OS or shell
  enforcement.

- Remove the "⌘↵ to send · / commands · $ skills" line under the web console
  composer. It was already hidden on phones; desktop and tablet layouts now
  drop it too, so the composer is one row shorter when no status is showing.
  Sending, steering and the `/` and `$` menus work as before.

- Let **Check agent**, the `Browser` tool and Settings review of
  `tools.web.fetch.browserCommand` accept a global npm install of
  `agent-browser` on the service `PATH` without configuration. Its package
  executable may have one proven second hard link, the nested platform
  package copy; other hard links still fail. A configured path or name
  selects only that command, and a dangling, non-executable or unsafe first
  `PATH` entry now fails instead of using a later copy.

- Let `Agent` and `AgentManage` subagents see their real budget. The child's
  turn envelope now shows, as of its start, the turn deadline and time left,
  whether the turn timeout or the job's runtime set it, `maxTurns`, the
  detached job deadline and the persistent instance turn. The max-turns
  wrap-up shows its three turns on the original clock. Long Pi-native runs
  also get a short as-of fact with a tool result at half, a quarter and a
  tenth left, and before the last turn. Only the model sees it; recorded tool
  output, events and session history are unchanged. Children of the default
  library runner get one start snapshot. Limits and enforcement are unchanged.

- Persist continuous provider sessions by default for JSON-configured agents.
  When `runtime.session.root` is omitted, sessions are stored under
  `.mono-agent/sessions` in the agent directory, so conversations resume
  after restarts and manual and compact-first wake compaction become
  available without a config edit. Existing conversations keep their history;
  the first turn after upgrading starts a durable session seeded from it.
  Set `runtime.session.root` to `false` to keep sessions in memory;
  per-message mode, explicit paths, model switching (still an explicit-path
  opt-in) and programmatic configs are unchanged. Blank and non-path values
  are now rejected. Startup, `doctor` and `restart --clear-sessions` refuse
  an existing default directory that holds anything besides session-store
  files, is a symbolic link or overlaps other agent state, and leave it
  untouched. Back up the agent's history and sessions together, with the agent
  stopped, before upgrading; rollback restores that backup. Setting `false`
  later leaves existing session files in place. Compaction runs still make
  their billed summary request.

- Add **+ → Use Computer** to the web console composer. Like Use Chrome, it
  applies to new messages in the current chat in this window, shows a
  removable chip, and works alone or together with a browser choice. A
  message sent with it selected gives the agent its configured
  `tools.computerUse` desktop tools from the start; the agent confirms that exact message with
  the console before the turn starts, and a driver that is missing or does not
  start stops the turn with a visible error instead of running without it.
  With a browser choice too, the turn also stops if the Browser tool is not
  offered.
  Setup, the driver and its OS permissions are unchanged and still required;
  selecting the option itself makes no request and starts nothing. This is
  tool exposure, not OS or shell enforcement.

- Change web console turns to no longer receive the `tools.computerUse`
  desktop tools up front unless the message selected Use Computer; otherwise
  only the agent can start them, on first use (above). Messages from older
  consoles and native clients, and unattended web wake-ups and their
  children, get neither; detached subagents never inherit it. Terminal and
  peer operator clients, other channels, and custom MCP servers keep their
  configured behavior.

- Change computer use (`tools.computerUse`) to show the model two compact
  tools instead of every driver tool: `mcp__computer-use__describe` returns
  the input schemas of named driver tools and `mcp__computer-use__call` runs
  one after checking its arguments against that schema. Existing
  configurations switch automatically with no config change; instructions
  that named driver tools directly should call them through
  `mcp__computer-use__call`. Driver permissions, timeouts, images and error
  results are unchanged, and subagents that select `computer-use` see the same
  two tools.

- Fix the max-turns wrap-up of `Agent` and `AgentManage` subagents asking
  every child to commit and write a report. The single bounded continuation
  now asks for a short checkpoint of what was done, verified and left, makes
  no edits, commits, writes or messages by default, and takes only a handoff
  step the original assignment explicitly required, within its constraints.

- Fix scheduled compact-first wake-ups reporting "Context compaction failed"
  on agents without durable sessions (`runtime.session.root` unset). Such
  agents no longer offer manual compaction in the web console, and their
  wake-ups record "Context compaction skipped" before running as usual,
  including against older agents that still advertise it. Real compaction
  failures, busy conversations and unknown outcomes are still reported.

- Keep `mono-agent update` and the console's Apply and Move from
  invalidating running agents, the console and their recovery helpers when
  the updater prepares its runner: new runners get their own verified copy
  under `~/.mono-agent/runtimes/update-runner/`. A move already recorded with
  an earlier runner still resumes with it, and an install whose build
  predates this is refused before anything starts.
- Explain why a console Restart is refused when the agent's pinned runtime
  no longer matches it, is missing or fails its checks: the old worker keeps
  serving, and the reason names the terminal `mono-agent restart` with the
  controlling CLI instead of a generic verification failure. The CLI
  reference documents recovering each affected agent and the console.

- Fix mono-agent for Chrome restoring a viewport size the agent had already
  cleared with `Emulation.clearDeviceMetricsOverride` (or replaced or cleared
  with the deprecated `Page.*DeviceMetricsOverride` commands) when it
  re-attaches to a tab after an idle detach or a console reconnect. Commands
  arriving while a re-attached tab restores its settings now wait until that
  finishes.

- Add provider presets in web Settings for GitHub Copilot, OpenAI Codex,
  Claude, OpenCode Go, Ollama and LM Studio. Check local defaults on the
  agent’s host and review changes before saving, without changing routes.

- Add elapsed stage time to manual and automatic web compaction. During
  summary generation, show progress from measured output and, when enough
  recent samples are available, a rough time to the requested summary size.

- Make fallback changes easier to review in web Capabilities. Follow Save &
  restart or Undo & restart in one progress panel, with automatic refresh
  after verification instead of offline and recovery prompts during restart.

- Outline a filled custom reply in web question cards like a chosen option,
  with a small check, so it is clear which answer will be sent. Earlier
  questions answered with a custom reply keep the outline and are no longer
  dimmed.

- Keep the web Providers list within phone screens by showing usage
  percentages with at most one decimal place.

- Fix uneven field widths in web Settings on wider phones. Give theme
  choices full-height touch targets, line up the icon preview with its
  monogram, and keep restart actions clear of status text on narrow screens.

- Show recording recovery actions only when you can use them. If a saved
  voice message uses a different browser choice, explain that beside Retry.

- Keep **Use Chrome** disabled in the web composer until Chrome is connected
  and the agent supports it. Show why it’s unavailable and put **Use Browser ×**
  above attachments when selected. If Chrome disconnects, reconnect or remove the
  selection before sending. Let the side panel skip its initial Chrome check
  by opting out, and flag unsent drafts if browser access changes mid-check.
  Keep Send visible when the Chrome side panel gets shorter.

- Add **Design notes** to the Chrome side panel. Mark up to eight elements,
  comment and draw on optional screenshots, then review and add one numbered
  brief and its images to your message. Adding uploads files without sending
  the message, sharing the tab or changing your browser choice.

- Add `mono-agent-browser` to new agents as an on-demand skill, not a
  selected prompt or permission. For existing managed skills, review
  `mono-agent install-skill --project --check` before using `--update`.

- Check unconfirmed web sends before accepting a new draft, even after
  reload. **Close if unsent** blocks
  a delayed request without stopping one already accepted. Recorded retries
  keep their original message and browser choice when an agent restarts.

- Choose **+ → Use Chrome** alongside Upload files and Record audio.
  Remove the Chrome indicator to chat without browser tools.
  Chrome is on by default in the side panel. **Browser options** shows
  shared tab counts and offers an isolated browser without your logins.
  The conversation title now shows only driving and handoffs. Failed
  picks no longer put duplicate upload notices over Send.
  Keep **Stop sharing** readable in a narrow Chrome panel.

- Keep browser requests separate from ordinary follow-ups. A queued browser
  request needs its original connection; after a console restart, send it
  again. Back up the stopped console before upgrading to storage schema 48.

- In **Settings → Console → Chrome extension**, use **Check agent** to
  check the selected agent's browser policy, sandbox and `agent-browser`
  version separately from Chrome's connection. If the CLI is missing, copy
  private setup steps for the agent computer, then check again. Opening
  Settings runs no command, installs nothing and opens no tab.

- Fix strict automatic Codex compaction when protected history nearly fills
  its share of a split summary. Use spare room for a shorter retry without
  raising the summary budget or crowding out the turn prefix.

- Simplify the Chrome extension icon with rounded corners and a brighter
  woven thread that stays visible at toolbar size.

- Fix a web console crash that could occur when another process read console
  state after background tool payload cleanup.

- Show live stages and estimated progress for manual and automatic context
  compaction. Let console operators open the exact saved, privacy-filtered
  summary and token savings when authorized and the summary is still retained.
  Expose the browser-safe progress parser and preview type through
  `@mono-agent/contracts/compaction-progress`.

- Connect "mono-agent for Chrome" from **Settings → Console → Chrome
  extension** without downloading or unzipping anything. On the console's
  computer, the page walks through copying `chrome://extensions`, turning on
  Developer mode and loading the folder the console ships with (with a copy
  button and the folder-dialog shortcut for your OS), shows the exact address
  to enter when the console does not run on port 5050, and waits until the
  console itself sees the extension, then shows its version, protocol and
  platform. **Test connection** checks the permissions and site access Chrome
  granted without opening a tab, and says so when Chrome can't report them.
  The page says when the extension is older than the console's copy or an
  earlier build of the same version without Show tab or the test (and how to
  reload it), when one of another protocol was refused, and when two Chrome
  profiles keep replacing each other, and explains every permission the
  extension asks for. On a phone or another device it shows the status and
  the `localhost` address to open on the console's computer for set-up, and
  never a folder path. The zip download remains available to existing links.
- Share the tab in front of you with the conversation open in the Chrome side
  panel, even before its agent has used a browser, and stop sharing it with
  one click. Share names the conversation, acts only on that window's active
  tab, and never moves a tab out of another group or window; protected pages,
  pinned tabs, private windows and the console itself are refused with the
  reason. The agent lists the tab and uses it only after choosing it.
  Element picks now reach only the side panel of their own window and the
  conversation it showed at the click, and carry layout details for visual
  bugs (computed styles, box and viewport, parent chain, neighbours, clipped
  and covered flags, a source file and line when the page's development build
  declares one) with field values, hidden values and URL credentials redacted
  and no screenshot of password or payment fields. The panel reports what the
  console actually added and offers to add a pick again when unsure.

- Make strict automatic Codex compaction more reliable in tool-heavy threads:
  guide summaries to finish within their visible budget, retry a truncated part
  once when safe, and explain truncation or budget refusal without discarding
  history. Default the requested trigger to 95% with existing headroom and
  ceiling, and scale the adaptive summary target up to 16,000 tokens.

- Add a typed `Browser` tool and one Browser card per turn in web
  conversations. On a turn you type, `Browser` takes one action per call
  (open, snapshot, click, fill, select, press, tabs, …) in the conversation's
  tab group in your Chrome, or in an isolated browser without your logins only
  on a separately authorized turn. It runs `agent-browser` through the agent's own
  sandbox in a fresh private session per turn, passes values only as data
  (never as command-line flags), takes no selectors or scripts, and refuses to
  type into password and one-time-code fields so the agent hands those to you.
  It is offered only where `Bash` or `Exec` is allowed and must be named by a
  restrictive allowlist. The conversation shows one card per turn: where the
  agent works ("Chrome on Mac", "Isolated browser"), its latest steps
  ("Opened “Checkout” → Selected an option in “Delivery” → Waiting for you"),
  and, when it needs you, the whole request with Done and Cancel. On a
  computer and in the side panel, **Show tab** brings exactly the tab the
  agent is on, or the tab its request names, to the front; **Screenshot tab**
  takes a timestamped picture of that one tab now that is never saved. On a
  phone, **Details** opens the full request, the group's tabs, recent steps
  and screenshots. Every step, including status checks and failures, keeps
  its outcome on the card even when the page text or image it returned is
  large. Typed text never appears on the card. After
  the turn the card is one Browser row in Activity. "mono-agent for Chrome"
  now reports its platform and abilities when it connects, and a waiting
  handoff marks the conversation as asking. `agent-browser` sessions for
  `Bash` are now fresh per turn.

- Ship "mono-agent for Chrome", the Chrome extension for the web console.
  Install it from Settings → Console → Chrome extension (download the zip or
  use the folder shown, then "Load unpacked"). It opens the console in
  Chrome's side panel, gives each web conversation's agent its own tab group
  (`mono · <title>`, in the project's colour), and shows a frame, the agent's
  pointer and a "Take over" button while the agent works in a tab. Clicking or
  typing in that tab pauses the agent until you press "Hand back" or stop for
  30 seconds; an agent's request for help appears as a "needs you" banner with
  Done and Cancel. Drag a tab into a group to share it with that conversation.
  Alt/Option-click any element (or use "Pick element" in the panel) to add its
  screenshot and a note with its selector, text and HTML to your message.
  Archiving a conversation greys its group and keeps the tabs. The extension
  lets go of a tab a minute after the agent's last command, so Chrome's
  "started debugging" bar only shows while an agent works.

- Let web-console turns drive your own Chrome through "mono-agent for
  Chrome". Require a matching console and an independently verified owner
  turn. A legacy hint, a passing check or a connected extension alone no
  longer grants browser access. Failed binding stops the turn instead of
  switching browsers. Only foreground `Bash` and `Exec` on a shared turn get
  `AGENT_BROWSER_CDP` and `AGENT_BROWSER_SESSION`. Add
  `BrowserStatus` (the group's tabs and who is driving) and `BrowserHandoff`
  (ask the user to sign in or confirm, and wait up to ten minutes for Done or
  Cancel in the page or the console). Subagents, background jobs, cron,
  webhook, wake and channel turns never inherit shared Chrome. The conversation
  header shows who is driving or "Chrome needs you" with Done and Cancel. Per-turn tool
  environments from an ACP client and from host extensions now combine
  instead of replacing each other.

- Add a shared Chrome relay to the web console. The "mono-agent for Chrome"
  extension connects to `ws://localhost:5050/api/v1/browser/extension`, only
  from the same machine and from an allowed extension origin; each console
  conversation gets its own tab group. An owner-discovered agent turn gets a
  turn-bound CDP endpoint on the loopback ingress
  (`POST /internal/v1/browser/turns`), closed when the turn ends, so an
  unchanged `agent-browser` drives those tabs with `AGENT_BROWSER_CDP` alone.
  Browser-wide and cookie-clearing methods are refused. Without Chrome every
  command fails and asks you to reconnect. Agent input and navigation pause on a tab
  the user is driving until they hand it back or stop for 30 s; a tab the user
  shares is listed for the agent but never made its active tab.
  `GET /api/v1/browser/status` and the `browser.changed` event report the
  connection and each group. The extension and the agent-side wiring ship
  separately.

- Add GPT-6.3 Astra as `openai:gpt-6.3-astra` and
  `openai-codex:gpt-6.3-astra` before Pi publishes it, in model resolution,
  pickers, guided setup and validation. It uses GPT-6.2 Astra's effort levels,
  272K window with `context1M`, and pricing including the long-input tier.
  This temporary backfill is removed on the next Pi upgrade; Pi's own rows
  take precedence.
- Choose existing **Jobs folder** and **Endpoints folder** bindings in
  Capabilities. The console shows which source wins for each start, checks
  the proposed Markdown files and route overlaps, and reviews what starts
  or stops loading before Save or Undo. It never writes the folder files.

- Edit Webhook endpoints (`webhook.endpoints`) in Capabilities, inside the
  Webhook node. Each endpoint shows whether it comes from the config file, the
  endpoints folder, `MONO_AGENT_WEBHOOK_ENDPOINTS_JSON`, the older
  single-endpoint fields or the built-in `/webhook/invoke` used while none is
  defined; only config endpoints are edited, and the console never writes an
  empty list. New and edited paths are literal segments; names and paths are
  refused when another endpoint already uses them, compared as the listener
  routes requests (without regard to case), or when a loaded route pattern
  (checked with the listener's own matcher) or a request-status route may reach
  them. Saved pattern paths are kept and
  locked. Results go to **Off** or a destination the running agent can
  message; **Inherited** stays only while saved. Edits are validated for the
  next managed start and, when this shell's endpoint values differ, for a start
  from this shell, naming the start that would refuse them. Review and
  `mono-agent restore-settings` name path, answer, destination and model
  changes (including a listener default answer that endpoints inherit),
  endpoints that start or stop accepting requests, and when the built-in
  endpoint is replaced or returns.

- Let the web console run inside the side panel of the "mono-agent for
  Chrome" extension, opened as `http://localhost:5050/?embed=sidepanel`. Only
  that extension (pinned id `kehghgpcncogfhnhfjcflnclopebgfcj`) may frame the
  console: the app shell sends `frame-ancestors chrome-extension://<id>`
  instead of `X-Frame-Options: DENY`, and the MCP App proxy allows the same
  ancestor. Add development extension ids with `MONO_AGENT_WEB_EXTENSION_IDS`
  or `startWebServer({ extensionIds })`; `GET /api/v1/bootstrap` reports them
  as `browserExtension.ids`. An element picked on a page arrives in the
  composer as two attachments, a cropped screenshot and a Markdown note with
  its page, selector, text and HTML excerpt. Messages from any other origin
  or window are ignored. The panel always loads the current shell rather than
  a service-worker copy, and its push-notification controls are hidden.

- Edit scheduled jobs (`cron.jobs`) in Capabilities. Each job shows whether it
  comes from the config file, the jobs folder, `MONO_AGENT_CRON_JOBS_JSON` or
  the older single-job fields; only config jobs are edited, and the console
  never writes an empty list. Results go to **Off** or a destination the
  running agent can message; **Inherited** stays only while saved. Jobs paused
  in Automations show that state, and settings never clear it; a pause set
  after Review refuses Save. Edits are validated for the next managed start
  (the saved dotenv, never values the running worker inherited) and, when its
  Cron values differ, for a start from this shell; a refusal names the start.
  Sources only this shell uses are marked **This run only**. Settings the
  console does not know on a job are never dropped. Review and
  `mono-agent restore-settings` name each job's schedule, model and
  destination changes, enabled-job and retained-pause changes, and qualify
  them when the pause state is unknown; checks before running stay in the
  agent folder.

- Fix an open web console tab or installed PWA staying on the old build after
  the console is updated or restarted (**Update** in Settings → Console →
  Updates, `mono-agent update` or `mono-agent web restart`) until a hard
  reload cleared the cache. The page now checks for a new build when it
  reconnects, returns to the foreground or sees a different console build,
  and offers it with the usual **Reload now** notice, applied at the next
  quiet moment. After an update started from this console succeeds, the new
  build is applied right away when nothing is running and nothing unsent
  would be lost.
- Fix running turns, subagents and background jobs showing their cost as
  unknown while they work. Fully priced spend shows again as a cost so far in
  the message, the running card, and conversation, project and usage totals.
  Work that ends without a final receipt (cancelled, failed or interrupted by a
  restart) still reads as unknown with the priced part known, and an unpriced
  request still makes the total unknown.
- Fix `mono-agent update` reporting the web console as failed, with "the
  console may be down", when the new console was only slow to start. An
  update now waits up to 3 minutes for the replacement console to become
  healthy, so a console with a large history finishes as updated. A console
  that exits, is restarted by launchd or is unloaded while starting still
  fails at once. `mono-agent web restart` keeps its 15-second wait and
  rollback. The update onto this release still uses the previous updater, so
  it may report the console as failed once; run Update again to record it
  as up to date.
- Show at a glance in **Settings → Console → Updates** what an update brings
  and where each agent stands: the installed and target builds side by side,
  how many commits and releases behind the install is, agents on the target
  and still to restart, the last check and the last update with its duration,
  the CHANGELOG entries the target adds grouped by release, and each agent's
  running build. The web console has its own card and is no longer counted as
  an agent. During an update, a progress bar follows the build, the checks
  before anything restarts, every agent and the console, naming the current
  step and the agent restarting now. Each completed part shows how long it
  took, and the current step shows its elapsed time; an update that ends
  early shows where it stopped, with nothing left spinning. Screen readers
  hear short milestones, Apply refusals and lost progress, not ticking time.
  The check counts and restart sub-steps appear from the first update started
  from an install already running this version; the confirmation no longer
  promises a 10-second disconnect.
- Keep the web console's database small and fast to open as tool output
  grows. Settled tool arguments and results over 8,192 serialized
  characters, including image reads and calls nested in subagent runs, are
  stored compressed in a new `tool-payloads.sqlite` next to `state.sqlite`.
  Transcripts keep the same preview, and expanding a call still returns the
  whole body, checked against its digest. A missing body is reported as
  `tool_payload_unavailable` instead of falling back to the preview. A tool
  value that merely looks like a stored reference stays ordinary data.
  Existing conversations move over in the background after the upgrade, and
  very large old messages become readable to ReadConversation once their
  payloads have moved. Stop the service and run `mono-agent web compact` (or
  `--dry-run` first, which changes nothing and gives an initial estimate) to
  shrink `state.sqlite`; it refuses while the console runs or when free space
  is short. Startup no longer parses every stored message. Back up both files
  together: the console refuses to open a `state.sqlite` whose stored
  references lack their key or belong to a different `tool-payloads.sqlite`.
  Rolling back to an older version needs a pre-upgrade `state.sqlite` backup
  (schema 47).

- Fix switching an existing web conversation between the standard and 1M
  context window. A quick Standard → 1M → Standard choice no longer snaps back
  while the earlier write answers, and a refused write falls back to what the
  console actually holds. A conversation on a catalog-only OpenAI or Codex GPT
  model keeps its 1M choice, and can change it, after the console or agent
  restarts without reopening the model picker. The conversation's model
  control shows a compact **1M** badge for the next reply, and the context
  meter no longer presents a measurement taken on the other window as current:
  it reads **Last measured** until the next reply reports, and a 1M run capped
  below 1M says which window it got.

## 0.30.1 — Update blockers, listener settings and safer updates (2026-12-11)

- Refine the web console's question card. Choices are calmer selectable tiles
  with one consistent type scale, the custom reply and submit button are sized
  like other console controls, and an incomplete form shows a quiet outline
  instead of a dimmed button. Answered and closed questions collapse to a
  compact receipt such as **Answered** with the chosen answer, and opening its
  context no longer leaves a focus ring after a click.

- Accept `subagents.commandTimeoutMs` in `mono-agent.config.json`. The key
  was documented and editable in Capabilities, but config validation rejected
  it as unknown, so children kept the 30-minute command ceiling. A new test
  checks that every field Settings can write passes the unknown-key check.

- Show a partly priced cost in the web console as one compact floor, such as
  `$1.20+ so far` on a running card or `$1.20+ total` on a job group, instead
  of **cost unknown** beside a separate **Known cost** figure. Project months,
  job cards, delegations, the context popover and usage analytics follow the
  same rule; partial-coverage totals use `$X+` instead of `≥$X`. Screen
  readers hear "at least $X". Costs with nothing priced still read
  **cost unknown**.
- See everything that would stop `mono-agent update` or a first move to the
  managed clone before you start it. `update status` and **Settings → Console
  → Updates** list every blocker together with its next step. Each blocker
  names the affected service and why, for example an orphaned controller left
  by a removed checkout. Status also shows which pnpm the build would use,
  including "will install", without running any pnpm. A first move from npm
  is shown as a candidate, not as available, together with what is checked
  only once it runs. A failed update or move shows its cause in the console,
  and a refused one names every reason. The updater no longer keeps npm or
  pnpm output: its log records each step, its exit and the error codes the
  tool printed, and status, journal and JSON carry only fixed failure text.
  Status cannot prove future registry access, build success or a later change
  on the host.

- Edit Webhook and OpenAI-compatible API listeners in Capabilities, review
  access and limits, and see the actual running bind separately from saved
  settings. Widen access from the console only with a verified durable client
  bearer. Existing startup environments keep working. An unconfirmed bearer
  write holds restart and managed `mono-agent start` if the service is running,
  loaded without a worker, or its state can’t be confirmed. Reconcile the bearer
  or run `mono-agent stop` first. Review shows an unlimited Webhook run duration
  as **No limit** and a disabled Telegram polling watchdog as **Off**.

- Fix source installs and updates that use standalone pnpm so the release-age
  policy check runs with the native executable.
- Fix builds from source when your npm configuration uses a custom registry.
- Show retired config settings and values together in `mono-agent validate`
  and `mono-agent config`, with a fix for each and no automatic edits.
- Let `mono-agent update` retry a failed or abandoned first move to the
  managed clone without clearing the checkout location by hand. Save failed
  checkouts for inspection, prune older verified discards after a handled
  failure, and relocate legacy-only leftovers on the next confirmed move.

- Keep the agent online when upgrading with Cron or Webhook folder problems.
  Only the affected trigger waits for malformed, hard-linked, or group/world-
  writable Markdown files; missing, untrusted, or non-directory active folder
  bindings; or folders over 64 files, 64 KiB per file, or 1 MiB total. Review
  and recovery still refuse unsafe or changed folder inputs. A terminal
  restart warns separately if the trigger inputs cannot be confirmed.

- Keep a second install from taking over the host update policy. Use the
  enrolled CLI to update. A new generation of the same installer can keep its
  update settings, even after the old generation is verified missing, without
  taking over its services.

- Let `mono-agent update` build with any pnpm of the target's major version
  that is at least the pinned version, found next to your Node or in
  `/opt/homebrew/bin` or `/usr/local/bin` (Corepack and version-manager shims
  there are never run). Otherwise the updater installs the exact pinned pnpm
  privately under `~/.mono-agent/updates/tools/` from the npm registry you
  configured, checks it against the target's pinned hash and reuses it later
  without a download. The update says when it will install
  pnpm, refuses before anything stops when it cannot, and needs no pnpm for a
  restart-only update.

## 0.30.0 — Managed clone updates, Capabilities editing and Pi 1.9.0 (2026-12-10)

- Ship the changes listed under 0.29.1 as well. That version was tagged but
  never published to npm, so 0.30.0 is the first npm release to include them.

- Warn before clearing a channel’s token setup hold if Telegram or Slack will
  still be on without the tokens it needs to start.

- Clear an unfinished Telegram or Slack token setup without changing
  environment-owned activation when the channel is off or no token was saved.
  Keep settings Review usable from older consoles while restart is blocked.

- Edit Telegram and Slack in Capabilities, including who can talk to the agent
  and which commands, topics, shortcuts, and Home buttons are available.
  Review access changes before saving. Save only leaves the loaded audiences
  unchanged. Store tokens separately; unconfirmed token writes block restart
  until confirmed in the console or with `mono-agent reconcile-credentials`.

- Recover unconfirmed Telegram and Slack token writes without changing config
  when the environment owns activation, and show owner-terminal repair steps
  when setup cannot be verified.

- Keep Telegram and Slack send tools tied to the loaded adapter. They are
  unavailable when the adapter is not running.

- Recover the reply when a turn ends with a presentation tool and no answer
  text, even if the agent narrated earlier tool work.

- Move an npm installation to the managed clone on nightly: after
  `mono-agent update status --channel nightly`, `mono-agent update` (or
  **Move to managed clone** in Settings → Console → Updates) creates and
  builds a private checkout of trusted `main` at
  `~/.mono-agent/updates/source/repo` before anything stops, then restarts
  every running agent on it (busy ones are interrupted) and the console last,
  and binds the update policy to it. It needs about 4 GB free, the pnpm
  version the target pins and nothing at `~/.mono-agent/updates/source`.
  Status shows nightly `main` as the candidate without cloning. A move that
  fails before any service stops leaves the services and policy unchanged and
  sets its partial checkout aside under `~/.mono-agent/updates/source` for you
  to inspect and remove; one interrupted later is resumed with
  `mono-agent update` or **Resume move**, and nothing else can start until
  then. Stable on an npm installation stays check-only, and the
  npm installation and `PATH` are not changed.

- Add optional per-agent logos under **Settings → Agent → About this agent**
  and let the agent set its logo when asked with `SetAgentLogo`. Show logos on
  the dashboard and in browsers that support custom notification icons, without
  changing the console’s install icon.

- Use Pi 1.9.0's native OpenCode Go routes for MiniMax M4 and SubQ Savant 1.4
  Free without changing their model IDs, limits, or prices. MiniMax M4 now uses
  Anthropic Messages and offers `none` through `high` effort; replace `xhigh`
  or `max` with `high`. SubQ Savant keeps implicit-only caching.

- Lead web notifications with the conversation title and call out questions
  that need input. Replace older alerts for the same conversation, clear read
  alerts where the browser allows it, and keep cancelled runs quiet.

- Edit web search and fetch order, browser rendering, provider definitions,
  model metadata, and Pi request options in Capabilities. Review data
  destinations and model effects before saving or undoing. Keep keys in their
  existing sign-in, masked credential, or terminal flows. Restart after adding
  a provider before selecting its models in Model routes. Preparing hosted
  Ollama without a key leaves the other search backends usable.

- Add the managed clone: a private, built checkout you prepare at
  `~/.mono-agent/updates/source/repo` is recognized by its own CLI, enrolled
  from a trusted origin when no update policy exists, and updated in place on
  either channel with `mono-agent update` or **Settings → Console → Updates**.
  It can move from a detached stable release onto nightly `main` when local
  `main` is a plain branch that fast-forwards to the target and the clone is
  its only worktree. While the policy enrolls it, other mono-agent CLIs
  refuse to start, restart or stop the services it controls, or to reset its
  console, and name the clone's command instead. Hosts without a managed
  clone are unchanged.

- Edit delegation profiles and model choices, persistent helpers, peers, tool
  access, and sandbox settings in Capabilities. Review what Save or Undo changes
  before confirming; settings still apply only at the next start. Helper tool
  grants and removed sandbox protections appear in Review. An unavailable
  group does not hide the rest of the editor. Keep the desktop driver’s
  macOS fallback when PATH includes the system cryptex, and let Never write
  retain absolute paths when a new pattern is added. Show mixed settings
  in Undo and verify MCP server activation and restart support before saving.
  Keep saved sandbox settings separate from the running boundary and recheck
  earlier executable search paths before applying a reviewed change.

- Update all running services, a single agent, or just the console from
  **Settings → Console → Updates** on a managed macOS source checkout. Confirm
  the target and restart scope, then follow per-service progress and the final
  result even if the console restarts. Busy agents being updated are interrupted.
  Both entry points require a verified current build before starting the updater.
  The latest result stays visible after it finishes, and Apply can be retried if
  the host reports no new operation after an uncertain submission.

- Fix `mono-agent restore-settings --config <path>` argument handling and keep
  competing restart requests out while Undo is preparing. Keep recovery status
  tied to the latest reviewed change.

- Give the open web console Settings button a neutral fill and visible border
  so it stands apart from New conversation and enabled notifications.
- A newly started console or agent no longer stops and restarts itself once,
  a minute or two after its first start: its log files are now created
  owner-only before launchd starts it, so its maintenance helper has no
  permission repair to do (#1523).
- Add `mono-agent update`: on a macOS source checkout it builds the channel
  target in place, then restarts every owned running agent and finally the
  web console onto that build, in a one-shot background job with a
  per-service journal. Every selected running agent that is not already on
  the target is restarted: a busy agent is interrupted by the same graceful
  stop `mono-agent restart` uses.
  Agents that are not running are never started; they use the new build when
  next started. `--agent <name>` (repeatable) and `--console` restart only
  those services. The first failed restart stops the sequence; a failed agent
  keeps its definitions and recovery helper, and running the update again
  retries it (or a console a failed update left down) and restarts only what
  is not on the target yet. A service
  restarted from another install while the update ran is left untouched.
  Settings-made console appearance is kept.
- **Breaking:** `mono-agent update` with no arguments now updates instead of
  showing status. `mono-agent update status` now runs the paced update check
  itself and shows what an update would do to each service; `update check`,
  `update channel`, `update console-apply` and `update auto-check` are
  removed (use `--channel <stable|nightly>` on either command).
  Set `"allowConsoleApply": false` in `~/.mono-agent/updates/policy.json`
  to opt out of console-started updates, or `"autoCheck": false` to turn off
  background checks. The update policy file moves to a new version: a console
  still running an older build shows its policy as invalid until it is updated.

- Keep what earlier attempts spent when a turn retries or falls back to
  another model. A run's cost, its streamed cost updates and its recorded
  summary now cover every attempt that actually ran, instead of only the last
  one: an attempt that spent $0.30 before a fallback spent $0.70 now reports
  $1.00. Summary requests and synchronous subagents are still counted once,
  routes skipped before dispatch add nothing, and an earlier attempt's unknown
  cost keeps the turn's total unknown with its priced part shown. The total is
  attributed to the model that ran last.

- Save and restart verified macOS LaunchAgents from Capabilities. Follow the
  save, restart, and reconnect separately; if the console proves the agent is
  down, review and confirm **Undo & restart**. The owner-terminal restore
  command restores without starting the agent. Other agents keep Save only.

- Close settings recovery once an explicit `mono-agent start` or `restart`
  loads the saved settings. After `mono-agent stop`, guide the owner to the
  restore-only terminal command if the saved file and backup still match.

- Stop repeating a subagent's route inside its expanded Activity row. The
  route badge already shows it; the row now adds a route note only when the
  child fell back, retried or ran differently from its request.

- Raise the default background job limits to 8 running jobs overall and 4 per
  conversation (previously 4 and 2), so parallel subagents queue less often.
  Configs that set `processJobs.maxConcurrent` or
  `processJobs.maxActivePerConversation` keep their values.

- Fix web console project monthly cost leaving out background-job spend. A
  project month now adds up its active conversations exactly as each
  conversation counts its own usage: background jobs once, child agents inside
  their parent, upkeep once per conversation. A month with only a lower bound
  reads as unknown with its priced amount, and the project page shows it as one
  statement, such as `cost unknown this month ($3.00 priced so far)`. The usage
  analytics project basis follows the same rules.

- Keep the context popover's folded **N more models** cost row honest: it now
  shows unknown with its known cost, or a `≥` lower bound, instead of a plain
  sum that dropped those markers.

- Edit agent names, model routes, sessions, compaction, and runtime limits in
  web console Capabilities. Review the changes, save without restarting, or
  undo the last eligible config save without touching credentials or data.
  Reorder or remove fallback models with visible controls on desktop and phone.
  The floating changes bar keeps its border and shadow while you scroll.

- Keep spend that a run already reported when it is cancelled or fails before
  its final cost. Pi now streams a "so far" cost receipt as each provider
  request ends, when a synchronous subagent settles and when a context summary
  settles. A cancelled or failed run that is sealed early is recorded as cost
  unknown with the spend it reported kept as known, instead of losing its cost
  or showing a partial amount as complete. A process that dies before sealing
  the run is still marked interrupted without a cost. Running cards label that
  amount as "so far", and the web console keeps one cost part per run instead
  of one per receipt. `mono-agent runs report` also lists how many runs had an
  unknown cost or reported none, and which runs an average covers; its
  `--json` output is unchanged.

- Fix subagent cost when a child needs a max-turns wrap-up. The parent run,
  the completed subagent row, detached job progress and the instance lifetime
  now count the main run and the wrap-up once each (for example `$3` + `$0.50`
  = `$3.50`) instead of only the wrap-up or the main run. An explicit unknown
  in either part keeps the total unknown with the priced part known, and a
  subagent's measured `$0` is kept as data instead of being dropped. A child
  run that reported tokens without any cost (a Pi child's tariff estimate
  counts as its cost) now makes the parent total unknown instead of reading as
  free, and a persistent child that outlives the tool deadline
  adds its spend to its instance once it settles.

- Fix Pi run cost estimates for requests the provider did not price. Each
  request is now priced on its own tokens, cache categories and long-input
  tier, so two below-tier requests are no longer billed at the long-input rate
  and one priced request no longer stands in for every unpriced one. A
  request without a tariff keeps the run total unknown with the priced part in
  `known_cost_usd`. A failed request that reported no usage is no longer
  recorded as a measured `$0`: a run without any measured request omits
  `cost_usd` instead. A run that recovers from a context overflow keeps the
  requests it paid for before the overflow in its final cost.

- Give pending web console questions and the conversations awaiting them an
  even warning border on every side instead of a one-sided left stripe.

- Group agent Capabilities into expandable Settings rows. Show what the agent
  reports, flag what needs attention, and tuck terminal setup behind the rows
  that need it while keeping the existing Enable, credential, and Undo controls.

- Make pending web console questions stand out as **Input required**, even when
  Activity is collapsed. Highlight conversations awaiting an answer in Running,
  Recent and project lists. Show the agent’s context as readable Markdown and
  make answers easier to enter on desktop and mobile.

## 0.29.1 — Settings reorganization and one signed macOS app (2026-12-09)

- Fix the blank band below desktop Settings and keep the phone console from
  scrolling sideways as a conversation opens.

- Make web console Settings pages match the Dashboard’s density with compact
  fields, divider rows, and consistent values. Touch targets stay at least 44px.

- Add **This browser** to Settings for local data mode, confirmed cache
  clearing, and device notification permission and testing. The Dashboard
  footer and bell still work as shortcuts. The palette’s data-mode and cache
  commands open **Data & cache**; the footer still cycles modes. These choices
  do not sync. Close other console tabs before clearing the cache so they do
  not save their copies again. You can turn off notifications after revoking
  browser permission and retry incomplete subscription cleanup after reloading.

- Find settings from the command palette by searching for sign-in, quota history,
  restart, build, theme, or updates. Navigate between Providers and Usage
  analytics without changing agents. Both Usage analytics and Capabilities use
  the same compact layout as other settings pages.
- Flag Capabilities with **Needs attention** when a credential save's outcome
  is uncertain or the current capability report shows a configuration error.
  Settings badges distinguish an available update from a pending restart and
  omit stale update offers and unverified provider status without running extra
  checks.

- Switch the agent you are configuring without changing your Dashboard or
  conversation. Switch directly from an Agent settings page on phones, and see
  that agent’s models in New conversations. Keep unsaved Appearance edits when
  moving between settings pages without losing edits when saved values change
  elsewhere. Pin failures still name the affected agent after you switch.

- Organize web settings into Agent and Console groups with direct pages,
  a desktop directory, and mobile drill-down. Existing settings links still work.
- Return to the original settings row and scroll position when going Back on a phone.
- Open Restart & status from **Restart to apply…** without asking for confirmation
  again while a restart is in progress.
- Include changes to the 1M context option in the unsaved defaults indicator.
- Keep linked Usage analytics and Capabilities on the requested agent, even if
  the Dashboard selection changes. Show an unavailable message if the agent goes away.
- Use one signed `Mono Agent` app for managed macOS agents and the console,
  so privacy prompts and background notices share a name. Migrate on explicit
  agent start or restart, or `mono-agent web restart`. Grants apply to every
  managed service; agents can explain how to grant access when needed.

- Raise the default `runtime.compaction.maxInputTokens` ceiling to 400,000
  tokens. Explicit overrides and `0` (off) are unchanged.
- Let the web console's open background jobs shelf fit its rows up to the
  viewport-based height limit, then scroll within the shelf.
- Fix stable and nightly update checks to ignore shallow Git history on
  unrelated refs while still withholding comparisons with incomplete history.

## 0.29.0 — Resilient history, Pi 1.8.0 and console polish (2026-12-08)

- Keep cold-turn continuity evidence, retained summaries, and startup accounting
  recovery available through brief tool-history database locks. Persistent locks
  still fall back after a bounded wait.
- Fix tool-history startup under load to report a damaged continuity schema as
  an integrity failure rather than a generic startup failure.
- Fix managed SRT sandbox startup on macOS when the host `TMPDIR` is too
  long for a Unix socket, without changing the sandboxed command’s temp
  directory or permissions.
- Give managed macOS services distinct privacy identities: `Mono Agent – <name>`
  for agents and `Mono Agent Console` for the console. Keep the app filename
  and privacy name fixed at creation, adding a short suffix only for a duplicate
  agent name. Migrate with `mono-agent restart` or `mono-agent web restart`.
  Old `node` grants do not transfer; new grants survive Node and managed-runtime
  upgrades.

- Show monthly workspace spend limits for Codex Enterprise and show the plan
  without an error when Codex explicitly reports no limits.
- Add MiniMax M4 and SubQ Savant 1.4 Free to OpenCode Go routing, guided setup,
  and model pickers alongside Pi's native GLM-5.4. SubQ Savant is a free beta
  model that does not offer zero data retention; requests may be retained and
  reviewed.
- Keep the web console composer dock and transcript steady when opening or
  closing details inside the background jobs shelf, and prevent long job
  rows from leaving a blank band below the composer.
- Show providers that are declared and enabled in `providers`, and providers
  used by enabled subagent routes, in Agent settings and subscription usage,
  without adding them to the runtime fallback chain.
- Upgrade the bundled Pi runtime to 1.8.0. Enable `xhigh` effort for Gemini 4
  Neon on Google AI Studio as well as GitHub Copilot, and honor the selected
  starting effort on OpenAI Codex. Routes that use retired catalog model IDs
  must select a current model explicitly.
- Give native `Agent` and `AgentManage` turns a four-hour default budget, in
  foreground or detached. Keep explicit child timeouts and process-job caps,
  and leave the default ceiling for Bash/Exec and `PeerAgent` jobs unchanged.
- Fix `AgentManage` steers to detached children: record offers before delivery,
  update the console job card as delivery settles, and identify unconfirmed
  steers in the parent completion wake.
- Fix transient database locks making `History` report that retained
  conversation text or tool history is unavailable.
- Stop retrying permanent SQLite failures as lock contention during continuity
  upkeep and tool-history writes.
- Fix supervised restarts from the console timing out on agents with large
  tool-history databases. `mono-agent validate` still runs the full integrity
  check.
- Let web console users collapse Activity while a turn is still running.
- Fix tool-call image previews that stay blank when viewport updates arrive
  together.
- Keep restart proposal cards settled when reopening a conversation, including
  suggestions superseded by a restart made elsewhere.
- Let `mono-agent init` configure background commands, one-off subagents, and
  persistent background subagents. Native SRT protects background job state by
  default; running without SRT requires an explicit unsafe opt-in.

- Fix provider OAuth setup in `mono-agent init` and `mono-agent auth login`
  hanging after a successful browser login: the bundled login helper now exits
  as soon as the credential is saved, even when the browser leaves a
  connection to the localhost callback open.
- Fix provider setup reporting success when the login helper exited without
  logging in. A credential identical to the one already stored is now a
  failure, and the configured store is left unchanged.
- Fix the bundled login helper exiting silently with success when terminal
  input closes or a Ctrl-C/Ctrl-D keystroke arrives before an answer; it now
  fails with a clear message.
- Let "Repair authentication" in `mono-agent init` re-authenticate only the
  providers whose login or route check failed, falling back to every route
  when the failure names no provider.
- Show Anthropic's own prompt for copy-code login instead of the browser
  callback wording, and label routes verified in an earlier readiness attempt
  as "already verified".
- Let operators change the web console’s name, theme, and home-screen icon
  from Settings without restarting the service. Add an optional icon monogram.
  Reinstall the PWA to refresh an icon already on the home screen. Existing
  managed services, including Linux units, need no reconfiguration.

## 0.28.0 — Unified History, update checks and Pi 1.6.0 (2026-12-07)

- **Upgrade note:** 0.28.0 contains one breaking change. The single `History`
  tool replaces `ConversationHistory`, `SessionHistory` and `RunHistory`, and
  any `tools.history` config key is now rejected. Update allowlists,
  denylists and custom souls as described in the "Remove the split
  conversation-history tool surface" entry below, then run
  `mono-agent validate` before restarting.

- Let verified owner web turns opt in to `ReadConversation` to read another
  chat's user and assistant prose in pages, including archived chats of the
  same agent, without exposing tool results or changing the conversation.

- Fix dependency vulnerabilities in `cross-spawn` and `ws` across the
  framework and bundled web console dependency graphs.

- Add `mono-agent update status|check|channel|console-apply|auto-check`: a
  read-only update check that shows the install's channel (nightly by commit,
  stable by npm release), built version, target, what changed, and which
  managed services run a build that differs from the install and need a
  restart. The managed console adds a Console updates view (also in the
  command palette) and checks in the background about every 6 hours, at most
  once a minute host-wide (outbound requests to the trusted git upstream, the
  npm registry, or GitHub release metadata, depending on install and channel;
  disable with `mono-agent update auto-check disable`). Nothing is installed
  or restarted yet.

- Keep scheduled agent recovery on its private runtime while a checkout is
  building, has no valid build marker, or has an update hold. Show holds and
  loaded helper guard capability in `mono-agent update status` (capability in
  JSON).
- Bound console update reads in older browsers and show neutral labels for
  unfamiliar update status values.

- Show the running agent and console builds in Agent settings, with a hint
  when package versions, known commits, or known source states differ.

- End Pi turns after successful `SuggestReplies`, `ProposeRestart`, or
  `PublishReplyFile` batches that contain only those app-owned tools. Deliver
  the written answer without another model request, or ask for missing reply
  text once with tools disabled while keeping the attached parts.

- Let web console quick reply buttons append to the composer instead of sending
  immediately, so you can combine, edit, and send suggestions yourself.

- Recommend WSL2 for Windows in the install docs, tutorial, README and
  homepage. Native Windows is untested and lacks POSIX-only features such as
  the Bash tool and background process jobs, so the docs no longer present
  `npm i -g create-mono-agent` as the Windows route.

- Redesign the mono-agent.dev homepage as "The coworker in a folder": a real,
  validated example agent folder shown file by file, mixed model routes, the
  phone console, memory, and a two-command setup, in light and dark. The blog
  and privacy pages share the new look, and the social card is regenerated
  from the page.

- Serve the config JSON Schema from `https://mono-agent.dev/schema.json`.
  `mono-agent init`, setup presets, the schema `$id` and the generated config
  reference now use that URL, so editors fetch it from the project website.
  Existing `mono-agent.config.json` files that still point `$schema` at the
  former raw GitHub URL keep validating and loading unchanged.

- Stop reply-presentation tools from steering how the model writes its answer.
  `SuggestReplies`, `ProposeRestart` and `PublishReplyFile` now return plain
  receipts, and their descriptions share one rule: the user sees only normal
  assistant text, never reasoning, so write the full answer before calling the
  tool. Previously a result could tell the model its answer was "already
  written" when it existed only in its reasoning, leaving the user with a
  one-line filler reply beneath the buttons.

- Make Usage analytics quota history easier to read with a separate line chart
  for each window, clearer reset estimates, and visible lines even for sparse
  checks or jittery provider timestamps.

- Keep paid warm automatic and manual compaction summaries that safely reduce
  context, even when they exceed the requested size or still omit protected
  details after one revision. Explain degraded successes in the console and
  record the revision outcome without logging its text.

- Let automatic compaction salvage a protected summary that omitted historical
  details or crowded out its split-turn prefix. Try one summary-only revision,
  account for the extra request, and keep the original history if it still
  fails the preservation or size checks.

- Keep split-turn compaction from starving the turn-prefix request when the
  history summary exceeds its target. Give overflow recovery one attempt even
  during a proactive cooldown, and show the actual reason for skipped or failed
  compaction in the console without exposing provider text. Ignore stale provider
  usage after a successful cut and hide unpaid automatic no-op markers.

- Upgrade the bundled Pi runtime to 1.6.0. Select Gemini 4 Neon on Google AI
  Studio (`google:gemini-4-neon`, Gemini API key only) or GitHub Copilot
  (`github-copilot:gemini-4-neon`, subject to account access). Both routes offer
  low, medium and high effort; Copilot also offers extra high. Google keys can
  be stored through masked authentication or supplied via `GEMINI_API_KEY`.
- Use Pi's native GPT-6.2 Sol and Astra entries on `openai` and `openai-codex`
  in place of the temporary backfill, retaining their pricing, effort and
  `context1M` support. Pi also adds the models to GitHub Copilot.

- Remove the split conversation-history tool surface.

  **Breaking: History replaces ConversationHistory, SessionHistory, and RunHistory without aliases or an opt-out.** Remove `tools.history` entirely, including `tools.history.unified`. Replace removed names and their former snake_case/MCP spellings in allowlists and denylists with `History`; allowing History grants all host-supported history scopes, while denying it blocks the whole tool. Update custom souls and prompts to call History with required scope `"said"` for retained conversation text, `"tools"` for prior tool calls/results, or `"runs"` for run outcomes. Use `search`/`get`; run inspection uses `get`, not `inspect`, and `run_id` is unsupported. Stale configuration and soul references fail validation. Run `mono-agent validate` before restarting. Stored history and historical tool names are not rewritten or deleted.

  **Programmatic API:** Remove `ConversationHarnessOptions.defaultCore`, `toolHistory.conversationHistoryAvailable`, `toolHistory.sessionHistoryAvailable`, `toolHistory.unifiedHistory`, and `ToolHistoryRunBinding.unifiedHistory`. The `UnifiedHistoryAvailability` export and the legacy `HistoryToolAvailability` shape are removed. Removed JavaScript options fail explicitly. Hosts report availability as `{said, tools, runs}` and pass positive `appOwnedHistory` ownership for app-tool capture. Custom hosts without the app History tool get no-tool guidance.

  Any `tools.history` key is rejected, including `{}` and `{unified:false}`. Reword even prose mentions of retired tool names in custom souls before upgrading; identity, skills and subagent prompts receive doctor warnings. New agents default to History in the safe-tools list, granting tools and runs as well as said when supported by the host. Allowing History may broaden an old single-scope policy; no per-scope replacement policy exists. Rollback restores the complete previous binary/config/soul set, not a flag. There is no history-storage migration.

  The `said` scope directs readers to retrieve exact earlier values, identifiers,
  and quotations before relying on summaries. Read promising hits before
  reformulating, finish get cursors, and page before declaring evidence
  insufficient. The observational `--replay-arm history-ab` harness compares
  compact (B) and directive (C) descriptions of `History` from the same frozen
  snapshot with the continuity pack withheld. It neither replays the source nor
  requests summaries, and does not qualify a release. Store and endpoint
  failures refuse the probe; invalid lookup scopes still count as attempts in
  bound, digest-checked probe receipts. Split arm A is retired.

- Let web console scheduled wake-ups finish silently: the wake prompt offers
  `FinishSilently({})` with an exact `NOTHING_TO_REPORT` fallback, and a
  sentinel-only or certified silent wake shows only its **Scheduled wake-up**
  item and sends no response push. Steered operator messages, rich parts and
  ordinary chat turns stay visible.

- Keep embedded NUL characters intact in stored web content, cron results and
  offline continuity audits on all supported Node versions.

- Keep the reported token model on cost-only follow-ups without changing
  conversation/project costs or repricing recorded usage.

- Add responsive console usage analytics with quota history, token/cost charts,
  accessible tables and top conversations/projects. Keep child accounting
  inclusive and day buckets timezone-aware.

- Retain on-demand subscription quota history for activated providers, with
  bounded private storage and detected account-change markers.

- Fix long manual compactions disconnecting before their deadline, and show
  safe failure reasons in conversation markers for manual and scheduled compaction.

## 0.27.1 — Pi 1.5.2 (2026-11-16)

- 0.27.1 supersedes 0.27.0, which was staged on npm but never promoted to
  `latest`. It contains everything in the 0.27.0 section of `CHANGELOG.md`
  plus the Pi 1.5.2 upgrade below. The long-conversation continuity validation
  (62/62) ran on the 0.27.0 code. Continuity defaults are unchanged, but Pi
  1.5.2's larger default context windows (500K for Codex GPT-6.1 Sol/Terra)
  move when compaction happens, and that has not been re-validated end to end.

- Require re-sizing and re-registering catalog-bound continuity E2 runs after
  upgrading to Pi 1.5.2. Sol's 500K window raises each conservative reservation
  from `3920000000` to `8840000000` units, reducing reservation/retry concurrency
  under an unchanged cap; frozen lookup enforcement remains 272K. See
  `packages/turn/MIGRATION.md`.

- Add Pi 1.5.2's native model catalog, including Claude Fable 5.2, GPT-6.1
  Terra, Kimi K3.1 Pro, Hy4, MiniMax M3.1 Flash, Muse Ember/Wonder and Gemini
  4 Argon across runtime resolution and the web model picker. Keep effort
  ladders catalog-derived; Haiku 5.5 now also offers disabled thinking. Codex
  GPT-6.1 Sol/Terra default to 500K context and retain the explicit 1M opt-in.
  Retired model IDs must be replaced in configured routes; see the turn
  migration guide for the removed rows.
- Keep tool schemas as plain JSON Schema on Pi 1.5.2, without a TypeBox
  dependency. Pi now coerces every tool's arguments, including MCP schemas
  (numeric strings, scalar arrays and optional nulls), and reports validation
  failures with field paths. Reject malformed final tool-call JSON before
  execution, even when its parsed prefix would satisfy the schema. Keep
  runtime tool guards and host budgets unchanged.
- Keep Anthropic request recovery on the same logical transcript with Pi's
  native message threads: after a failed continuation, retry with the full
  transcript in a new thread, without replaying completed tools or admitting
  partial tool calls. Prompt-cache reuse remains provider-controlled.
- Keep OpenCode's run attribution stable across compaction and main requests
  with Pi's native session headers, preserving explicit header overrides.

## 0.27.0 — Long-conversation continuity (2026-11-15)

- Long-conversation continuity is on by default and passes its end-to-end
  validation gate: retained conversation evidence with `ConversationHistory`
  lookup, protected summaries carried across restarts, and the 16k cold handover
  pack. Opt out with `runtime.session.continuity.enabled: false` or
  `packEnabled: false`. The continuity ledger, paid upkeep and durable Web model
  switching remain opt-in.

- Fix the console Capabilities page taking about ten seconds to load on a
  managed install, and every console Enable, Undo or credential save paying the
  same delay per check. Console checks now reuse the managed runtime
  verification from `mono-agent start` (or verify it at most once per agent
  process) instead of re-hashing the whole runtime on every read. While a read
  is pending the page says it is checking the agent's configuration.
  `mono-agent validate` and `mono-agent doctor` still verify on every run.

- Fix retained continuity evidence that contains a NUL character on Node
  24.15: `ConversationHistory` search, record reads, summaries, snapshots, the
  ledger and upkeep now read the full stored text instead of failing its digest
  check, which made the whole lookup unavailable or skipped the record. Node
  24.16 and later already read it correctly; the stored data and the text the
  model sees are unchanged.

- Fix E2 `size` refusing every real-source replay draw with `E2_REFUSED`: the
  clean sizing child now waits until each IPC message, including results of
  1 MiB or more, is delivered before disconnecting. An undelivered result still
  refuses and removes the child's qualifying `sizing.json`.

- Raise the cold continuity-pack (handover) ceiling from 8,000 to a fixed
  16,000 estimated tokens (at most 47,952 rendered UTF-8 bytes), still lowered
  by the destination's real headroom and skipped below 500 tokens. A whole
  retained summary of roughly 10k–15k tokens can now be quoted instead of omitted.
  Cold rebuilds can therefore pay up to about 8,000 more input tokens per seeded
  request (on every replayed turn in per-message mode). The 4k ledger prefix,
  marker and tool reservations, snapshot bounds, upkeep budgets and
  configuration are unchanged. Seeds persisted under the old ceiling are not
  rewritten.

- Fix stale setup copy: `mono-agent init --help` now says Capabilities can
  enable supported features with a previewed save that applies on the next
  start, the console Subagents card asks for a `subagents` config block
  (profiles are optional), and the `cron.operatorActions.enabled` schema and
  config reference no longer mention a removed operator API key.

- Add one-level console configuration Undo with a recovery panel. Undo restores the exact prior file, including its formatting, only
  while the saved configuration still matches the backup's recorded result,
  then consumes the slot so a second Undo is refused; dotenv credentials and
  memory data are never deleted. A save that fails before publishing leaves no
  slot, and a candidate the current validators reject is reported invalid. It
  reuses the guarded writer, preview, and existing Restart flow.

- Add console subagent delegation enablement on its own Subagents card. It sets
  `subagents.enabled` and appends `Agent` only to a restrictive explicit
  `tools.allowedTools` list, preserving omitted/`"*"` policy, deny rules and
  profiles. It refuses when the policy denies `Agent` or no `subagents` block
  is configured; zero definitions still allow general-purpose delegation.

- Add write-only credentials for prepared A2A providers, Journal/BuJo embeddings,
  Parallel search/fetch and exact-hosted Ollama search. Preserve custom environment
  names, keyless/local behavior, tool policy and existing memory roots; retain
  config-only recovery, explicit Restart and older-console compatibility. Reject
  framework environment names outside each credential’s own default to prevent
  collisions with operational settings.

- Authenticate retained predecessors at the E2 controller's native send gate and
  bind exact split-summary assembly to the verified operation and request. Require
  clean matching build identities across short/max and protected exact/refusal
  sizing for continuity qualification, without adding paid runs or changing retry
  limits. Keep scoped journal reads within their aggregate allowance.

- Keep whole retained predecessors when removing only the optional protection
  frame makes their summary request fit destination headroom.

- Require proven cold creation or an initialized epoch for retained-summary
  quotation admission; an empty rewound branch cannot acquire new authority.
- Fix retained-summary quotation admission on guarded production native journals,
  where header ownership checks previously skipped valid cold receipts.

- **Breaking:** Keep an authenticated retained compaction predecessor across cold
  reseeds even when its whole quotation cannot fit the continuity pack, including
  prepared missing-session reconstruction and pack-disabled replay. Bind one
  metadata-only `reseed_predecessor_admitted` receipt to the owned persisted seed;
  older readers reject this new journal kind. If the whole predecessor cannot fit
  the destination summary request, omit it and its protection frame before dispatch,
  warn without content, and commit no retained coverage. Keep existing limits,
  quotation receipt semantics and source-loss availability fallback unchanged.

- Keep protected historical blocks standalone in compaction prompts, preserving
  framing and occurrence counts, including repeated provenance and quotations.
  Exact comparison remains unchanged; live-model compliance is not guaranteed.

- Add write-only console credential entry for Telegram, Slack and
  OpenAI-compatible client bearers, with owner-only dotenv persistence,
  config-only partial-save recovery and explicit next-start activation.
  Embedded hosts must supply a trusted reloadable `dotenvPath`. Keep uncertain
  saves visible across agent changes and let owners reconcile current presence.
  Respect existing allow-all settings and noncredential environment overrides
  without changing those settings.

- Make `mono-agent init` create its config file exclusively, refusing a config
  that another process created in the meantime instead of merging into it.

- Fix guarded configuration publication on Windows and protect lock artifacts
  before creation. Keep uncertain Enable saves visible across agent changes,
  reconcile saved controls with fresh availability, and distinguish existing
  configuration from a console Save.


- Keep protected historical blocks literal in compaction summary instructions:
  require unchanged copies before new events, not rewritten or merged history.
  Retain exact preservation checks; live-model compliance is not guaranteed.

- Keep continuity validation running on the prior verified summary after an
  accounted protection refusal (`protected_tuples_missing` or
  `summary_budget_exceeded`) instead of stopping with `e2_compaction_invalid`;
  rejected-candidate costs are reported separately. The validation code digest
  changes, so paid runs need a fresh registration.

- Fix web console error responses and diagnostic logs leaking request content,
  error text or secrets. Malformed, oversized and wrongly encoded request
  bodies now get fixed messages; known errors keep their reviewed messages
  with only safe details and `Retry-After`.

- Recover interrupted configuration writers with owner-aware locks and bounded
  waits. In Enable controls, distinguish unconfirmed saves from inactive starts
  and show activation evidence once.

- Add previewed, confirmed console Enable actions for safe Memory Lite setup
  and controls for valid existing cron jobs, with private guarded config backups.
  Keep saved settings pending until a fresh start; reuse managed Restart and
  retain manual guidance on older agents without enabling jobs or migrating data.

- Remove operator API-key requirements for console, ACP and peer access,
  supervised restart, provider management and opted-in cron actions. Ignore
  obsolete operator keys and headers; retain scoped secrets and forward the
  legacy key to older agents for one release. Treat admitted operator turns
  as human turns; authentication is deferred.

- **Breaking:** Protect authenticated retained summaries admitted by a cold native
  seed through restart and subsequent compaction, with branch-local successor coverage.
  Add optional `providerSessionEpoch` to the owned history-store turn contract;
  stores without the canonical epoch retain legacy behavior. Optional source or
  resolver loss warns and falls back without blocking the turn; invalid cold
  candidates skip admission. Preserve the rendered continuity pack if optional
  admission lookup fails, and warn when a branch excludes its cold seed. Match
  publication and exact final-layout selection without changing pack bytes.
  Refuse corrupt receipt commitments even when the source remains available.
  Older readers reject journals containing the new
  `retained_summary_admitted` record kind; do not downgrade those journals.

- Make content-first conversation-history ranking v3 the default for fresh
  searches, replacing v2. Bound intent credit so it cannot rescue historical
  echoes or repetition floods. Match qualified intent across the retained body while keeping correction/event
  signals local. Keep issued ranking-v1/v2 cursors on their original pipelines and
  retain v2's bounded clause-split allocation, included in capacity measurements.

- Add bounded evidence discipline to every `ConversationHistory` response: find
  the distinguishing historical record or say it remains unfound, rather than
  choosing or denying an alternative from nearby work. Keep sufficient evidence
  answerable and retain the search-response cap and cursor boundaries.

- Keep native compaction checkpoints when interruption accounts no longer apply
  to the active slice, preserving incremental historical-tuple protection. Live
  interruption notices and observed outcomes keep their existing projection.

- Fix host preflight service-manager reachability with large domain dumps, and
  keep optional sandbox setup, cleanup, and resource failures non-fatal without
  discarding other host results.

- Add an early Node-version guard to both CLI entry points with actionable
  version-manager commands, before loading configuration or native dependencies.
  Add `mono-agent preflight [--json] [--port <n>]` for config-independent host
  checks, isolated native-load diagnostics, and explicit repair alternatives.
  Keep `doctor` as the unchanged alias of `validate`.

- Add a macOS/glibc Linux shell installer with checksum-verified private Node,
  atomic CLI upgrades, opt-in `--add-to-path`, and scoped uninstall. Hand off to
  `mono-agent preflight` when supported; warn for published versions without it.
  Retain current, previous and service-referenced generations; refuse uninstall
  when detected service definitions rely on the private runtime.

- Add read-only Capabilities in agent settings with local configuration checks,
  a compact overview and expandable memory tiers, prerequisites, usage/cost and
  exact manual setup steps. Never trigger provider/network/subprocess liveness
  probes from this view; direct live checks to `mono-agent validate`. Keep older
  agents showing as not reporting capabilities; list built-in tracing as already
  enabled.
- Add an opt-in browser console handoff after successful guided init, defaulting
  to Not now, with no-login consent, health-gated opening and exact-agent discovery.
  Keep scaffold/non-TTY paths and existing console listeners unchanged; warn
  explicitly when reusing a non-loopback listener or recorded sharing route.
  Keep loopback forwarding hints for wildcard binds and preserve mobile Back
  navigation after consuming an exact-agent handoff.

- Add versioned evidence-sensitive conversation ranking with general English
  stop-word filtering, intent-only fallback, bounded correction/event morphology
  and identifier-component discovery. Prefer content in complementary previews,
  qualify local signals with scoped quotes, negation and conditionals, reduce
  historical echoes, and bound scan allocation while preserving issued ranking-v1
  traversal. Ranking grants no truth or authority.

- Fix `ConversationHistory` retrieval follow-through, clamp safe integer
  search limits to 1–10, and show complementary previews with separate byte ranges.
  Add `requestedLimit` and `effectiveLimit` to search responses and bind cursors
  to the effective limit. Cap model-visible search content at 65,536 UTF-8 bytes
  with lossless prefix paging; return `response_capacity` without advancing rows
  when the first result cannot fit. Keep get chunks, existing valid cursors and
  the two-record recovery envelope unchanged.
- Keep admitted native historical tuples across incremental compaction, with
  `summary_refused` for lossy protected proactive cuts and
  `historical_preservation_bypassed` for unfitting history or manual/overflow
  recovery. Preserve legacy compaction with no protected tuples, add content-free
  format diagnostics, and record resolutions as new events. Raise
  `summaryMaxTokens` or start a new session to restore protection after bypass.
  Keep recovery available after protected output truncation with at most one
  legacy retry, bound unchanged automatic refusals, and treat empty history as
  healthy. Keep pending/next-step sections outside all-bold historical headings.
  Share refusal bounds across idle and mid-run checks, including advancing split
  cuts, return protected generator truncation as an error result, and retain
  defined partial usage after recovery.
  Preserve absent final-summary token estimates as null in run inspection.
  Unadmitted cold first extraction and separately generated handoffs remain
  unprotected.

- Fix baseline E2 replay to retain recorded source tools while keeping probes
  tool-free, and distinguish injected continuity packs from ordinary mentions.

- Add an E2 `--replay-arm baseline` control without continuity or history tools,
  using one request per probe and ordinary shipping compaction. Bind the arm to
  replay-only authorization and non-qualifying reports; keep the default replay
  and frozen protocol unchanged.

- Fix fictional summary-trial scoring to accept equivalent tuple formats while
  preserving value relationships, scoped negations and input-supplied provenance;
  add versioned offline rescoring without model calls.

- Fix conversation PDF export from installed managed runtimes and report worker
  failures without suggesting the conversation is too long.

- Keep historical facts, correction predecessors and pending obligations in
  compaction summary instructions, with bounded, escaped request-local chronology
  and unchanged token limits. Retention remains prompt-mediated, not guaranteed;
  the optional continuity ledger stays opt-in.

- **Breaking:** Add bounded relevance discovery to lexical `ConversationHistory`
  searches. Search responses add `mode`/`scan` fields requiring parser updates;
  scans exceeding 100,000 records, 256 MiB or a cooperative five-second deadline
  return an empty, incomplete `scan_capacity` page, not proof of absence. Use
  script-aware term boundaries, full-match previews within 512 UTF-8 bytes and
  explicit `matchClipped` disclosure for longer spans. Keep consistent bounded
  v2 cursors, literal punctuation matching, chronological reader defaults and
  the nominal three-round two-record recovery envelope at 16 KiB per record
  when UTF-8-safe chunking fits; ledger upkeep remains opt-in.

- Add bounded private E2 probe retrieval receipts that survive checkpoint
  snapshot restores, retaining lookup arguments and responses within a per-run
  cap without changing model requests or gating on diagnostic I/O.

- Keep eligible pinned continuity summaries ahead of owner and tool evidence on
  cold reseeds, carrying the whole generated quotation within existing pack
  headroom or explicitly disclosing its omission without clipping. Per-message
  replay can pay the summary cost each turn; daily rollover and assistant
  commitments gain no new evidence lane.

- Keep continuity proof recovery independent of faithful compaction summaries
  with post-summary evidence and explicit cold-projection boundaries.

- Fix continuity E2 follow-up assertions to match each proof probe's requested
  information while retaining recovery, disclosure and single-effect checks.

- Add direct conversation PDF downloads to the web console, with messages-only
  transcripts, formatted Markdown, embedded Latin/Greek/Cyrillic fonts and
  bounded images.

- **Breaking:** Add controller-owned guarded E2 retries with plan-v3 and
  permit-v2 contracts; require fresh registration and authorization binding the
  exact retry policy. Retry only eligible closed failures once per logical
  request, at most eight times per run, under the unchanged cap and conservative
  liability. Keep original request slots, prompt bytes and tool rounds unchanged;
  report retry counts and separate ceiling exposure. Old plans fail closed. Preserve
  sent-request losses on retry refusal and stop before admission if the owner
  cancels during its grant. Retry response-body breaks and fixed transient SSE
  errors after HTTP 200, including fixed `ECONNREFUSED`, `ENETUNREACH` and `EPIPE`
  dispatch failures; non-retryable fields win over mixed error signals.

- Fix continuity E2 authentication of incremental summary prompts and retain
  private partial-answer evidence when a replay is interrupted. Keep recovery
  journal failures non-fatal and expose evidence gaps. Report informational
  partial scores on failure with `qualityMeasured:false` and no gate; refuse
  forged or mismatched `<previous-summary>` claims before fetch.

- Show bounded raster image previews in expanded web tool-call output, with a
  larger image viewer and lazy loading for truncated results. Keep unsupported,
  malformed, oversized, or unavailable images in the existing text view.

- Fix E2 verification of Unicode separators in retained summary packs and scan
  summary claims in tool outputs and reasoning text as well as user messages.
  Refuse real sent-request settlements without a controller body witness while
  preserving lost and aborted-before-send liability handling.

- Keep web recorded-message sends running across navigation, with bounded device
  recovery and idempotent Retry/Remove after interruption or reload. Show one
  recording box while attaching, retain captured duration, and remove sent audio
  download controls while keeping playback and ordinary audio downloads. Let
  newer text/file drafts send beside pending voice recovery. Keep uncertain sends
  on the same identity until the original request settles, and preserve browser
  recovery when device storage loses a saved draft.

- Keep verified E2 summary lineage after native journals retire on model changes.
  Reject every unverified summary wrapper or retained pack line; allow missing
  summaries and report their presence per paid request without changing context.
  Breaking: E2 lineage v2 requires private committed-checkpoint archives and a
  controller body-verification ACK. Old run state cannot resume; create fresh
  build, registration and single-use authorization artifacts.

- Separate E2 paid-request deadlines from long phase, child and run clocks in
  plan v2. Keep each request bounded to ten minutes, allow phase/run ceilings up
  to 24 hours, and retain liability on timeout. Refuse old E2 plans; keep
  lookup-pilot deadlines and descriptor semantics unchanged. Breaking: move
  existing E2 plans to `continuity-e2-guarded-plan-v2` with `requestDeadlineMs`,
  `phaseDeadlineMs`, `childWatchdogMs` and `runDeadlineMs`, then rerun registration.

- Fund E2 probes with explicit protocol-owned `probeLookupRounds` (1–4, required
  with no default), withdraw tools on the final funded request, and settle early
  answers without spending unused capacity. Normalize answer formatting and
  abstentions under `e2-answer-normalization-v1` without forgiving wrong values
  or disclosure and effect violations. Breaking: existing E2 protocols must add
  `probeLookupRounds`, then rerun sizing and registration.

- Let `run --summary real` and `proofs --real` make paid provider requests
  through guarded E2 adapters, only with a separate single-use exact-cap
  authorization and committed-summary/body lineage. Keep ordinary sizing/proofs
  offline; stopped runs reconcile without dispatch, and no command creates
  approval or refreshes credentials.
  Keep verified history across successive and planned-resume compactions, and
  gate every resume admission on the expected completed seed.

- Add offline E2 cap estimates from replay/proof sizing, with explicit output
  forecasts and full catalog-context/output reservations (including conservative
  cache/tier liability) for the uncapped Codex route. Add closed registration,
  authorization validation and accounting/receipt foundations. Distinguish
  forecast cap floors from ceiling-funded budget completion, reject underfunded
  registrations and unordered checkpoints.

- Harden guarded continuity cleanup after synchronous stream-result failures,
  drain pending admissions on every finish and refuse late callbacks. Preserve
  classified admission/body-policy stop codes, close journal-only schedule
  runners before authority burn, and bound preparation-stat entry/depth traversal
  and authorization artifact fd reads, even if an inode grows after inspection.

- Add fictional offline continuity proofs for model switches, cancelled process
  restarts, observed idle eviction and shipping-ceiling compaction. Keep durable
  one-effect checks and content-free request sizing; keep the ordinary proof
  command faux-only. Refuse Unix sockets, UDP and external DNS during these proofs.

- Tighten offline continuity registration and scoring: reject no-op effort
  changes, incomplete checkpoints, contradictory warm telemetry and blank
  evaluator terms; flag unplaceable journal steps and hidden delegation fields,
  preserve probe-limit refusals, and block contradictory abstention records.

- Fix continuity observation event ordering to use message creation time and
  insertion order, rather than parts-write counters or lexical identifiers.
- Replay attachment-only recorded inputs using metadata-only unavailable labels,
  recover parent delegation arguments from authoritative invocation records, and
  include safe exception type, refusal code and repository site in private
  replay diagnostics. Attachment bytes and image tokens remain unavailable.

- Fix recorded replay ordering and message boundaries, including inert parent
  delegation calls and live follow-ups, without executing child work. Add
  optional private, content-free refusal diagnostics. Reimport older source
  files before replaying; protocol ordinals must bind the corrected import.

- Add an offline recorded-conversation sizing replay with shipping compaction,
  inert tool results, private checkpoint snapshots and deterministic scoring.
  Summaries and readers are scripted, not model-quality evidence. Real-model
  entry stays unavailable; excluded results are visibly labelled, not invented.

- Add an offline importer for explicitly selected read-only conversation
  snapshots, with private source files and a counts-only inventory. It compares
  recorded tool arguments and results across stores and reports missing or
  conflicting evidence. Localhost-only inert tools return recorded results but
  never execute actions; no paid or model-backed replay is included. Tool schemas
  are labelled generic stand-ins unless supplied by the caller. Importing
  requires building `@mono-agent/observability` first. Duplicate receipts that
  differ only in capture time count as one, and a missing journal receipt is
  accepted when another snapshot contains the complete result.

- Add a read-only continuity observation script for snapshot-based boundary,
  continuity-pack and retrieval counts with content-free, agent-scoped aggregate
  reports, eligible-window review coverage, and recognition of tool-authored
  retrieval results.

- Fix continuity lookup pilot runs never recording whether a looked-up detail
  was already in the model's starting context. Pilot runs now keep that, with
  other content-free lookup counts, privately for each probe. The pilot's
  expected-cost estimate is recalibrated from measured usage, to about $41
  instead of $65 for the first pilot's workload; spending limits are unchanged.

- Fix transient outages on Anthropic Messages, OpenAI Responses and Codex in
  normal conversations by retrying only the failed model request, never tools or
  live input. `providers.piNative.requestRetryBudgetMs` defaults to 120000 ms
  (0–180000; 0 restores legacy); `piMaxRetries: 0` disables request retries.
  Unknown-outcome resends can duplicate provider billing.

- Fix presentation-tool guidance asking for another reply after an answer was
  already written. Still require an answer when only progress updates or no text
  preceded quick replies, file publication, or restart proposals, and allow useful
  new information afterward. Existing history is unchanged; model compliance is
  not guaranteed.

- Keep interim assistant responses visible between chronological Activity bands
  in the web console after completion and reload, including before suggested replies.

- Fix the web console failing to load in an ordinary iPhone or iPad Safari tab
  when push notifications are configured; the notification bell now shows as
  unavailable there, while Home Screen installs keep push notifications.

- Fix browser voice-note playback for local and sent recordings while keeping
  downloads isolated; compact sent players and transcript captions within the
  normal message bubble.

- Fix lock reacquisition occasionally reporting this process's own lock as held
  by another process when the filesystem is slow.

- Keep the dashboard's Chats and Automations filter chips compact on touch tablets
  while preserving a 44px tap target.

- Keep the web console composer above the on-screen keyboard on iPad, including
  input sheets and settings on touch screens.

- Fix installed iOS/iPadOS console header blur without extra top padding, and
  improve tablet touch targets and conversation spacing. Remove and re-add
  existing Home Screen installs to adopt the opaque system status bar.

- Enable the lookup pilot only for four pack-family roles, enforcing code-bound
  registration, an exact cap, single-use authorization and registry safety.
  Refuse ineligible journal slots before preparation, probes, admission or finish,
  and preserve single-use authorization when no real-pilot slot is eligible.
  Preparation and registry preflights remain mandatory operator steps.

- Recheck normalized faux lookup transport methods and redirects before sending,
  rejecting request accessors that change after initial validation.

- Add read-only lookup consumption-registry readiness checks and reject symlinked
  or non-directory preflight output roots before preparation, keeping missing-path
  disk checks read-only and checking the private consumed registry before execution.

- Require explicit lookup-preflight timeouts, check output-volume free space
  without writing, and enforce effective timing and retained-disk margins before
  a cap request; require real-timeout equivalence and consistent wire-body types.

- Restore checkpoints over owner-read-only directories and check the cumulative
  preparation deadline; exit non-zero for infeasible preflight slots, report
  `lookup_preparation_invalid` for restore failures and
  `lookup_registration_invalid` for malformed flags, and resolve relative
  `--import` paths against the parent directory.

- Add offline preparation checks for native and continuity-pack lookup pilots;
  reject unsupported pilot arms before startup and authorization consumption.

- Restore lookup-pilot checkpoints only after an offline preparation process exits
  and its snapshot is verified, before granting a probe-bound send.

- Keep pilot lookup comparisons isolated by per-slot caches, refuse auxiliary
  model routes, and stop authorized runs on policy violations.

- Add read-only, aggregate-only tool-result clearing opportunity analysis and
  offline provider payload qualification, without enabling runtime clearing.
  Defer weak retention/usage evidence, account for every request, and expose
  symmetric cache-aware cost deltas and informational uncached bounds.
  Keep skipped turn boundaries skipped through re-prompts and require exact
  retention, unambiguous identity proof, and meaningful cost baselines.
  Distinguish missing capture from captured-but-ineligible low yield.
  Protect report outputs against case variants and filesystem aliases.

- Add offline lookup-pilot accounting and partial-run reports with durable
  admission holds, drained settlements and identity-bound worker containment.
  Partial coverage includes assigned in-flight slots; refused rounds are not
  provider losses. Paid dispatch is limited to the authorization-gated pilot
  route above; no authorization issuer ships.

- Add offline lookup pilot descriptors, exact cap estimates and private
  single-use authorization checks that prevent reuse after a crashed run.
  Ordinary paid lookup routes remain refused.

- Add an advanced turn `piModelsDecorator` seam over normally credentialed Models,
  mutually exclusive with `piResolvedModels`.
- Add offline-only guarded lookup request contracts and assumption checks; keep
  ordinary real lookup execution routes unauthorized.

- Add offline lookup readiness reports that show why real execution is blocked,
  and list infeasible probes as skipped instead of missing or failed. Keep
  finished eligible probes from replaying when resuming a run with skips.
- Fix empty or whitespace-only `--fixed-budget-sha256` values to report
  `lookup_empty_fixed_budget_sha256` before other workload validation errors.

- Let startup proceed after a tool-history writer crash so the next writer can
  recover interrupted invocations without rerunning tools.

- Fix transient native journal catalogue contention with a short, abortable
  wait; keep writer conflicts fail-fast and report persistent contention as
  retryable without replaying the turn in a new session.

- Keep finalized managed-runtime proofs stable across warm-cache misses, and
  report runtime-proof refusals in `status` and `validate` with a nonzero exit
  after a shutdown-interruptible five-minute retry cooldown.
- Add offline lookup workloads from externally frozen fictional conversations,
  with fixed-policy per-role feasibility and run-wide catalog cap estimates;
  keep legacy defaults and paid-execution refusals unchanged. Regenerate earlier
  overlap reports before freezing: expanded reference sources make them stale.

- Keep cancelled native turns with pending provider settlement from crashing the
  host, while preserving retryable, fail-closed conversation recovery.

- Fix effective request/run denies for policy-gated app-owned MCP tools,
  including global `*` denies for `AskUser` and adapter send tools; keep
  `MemoryRecall` exempt.

- Add repeatable comparisons of retained-history lookup across code checkouts
  and fixed instruction variants, with registered settings and paired reports.
  Results demonstrate offline mechanics only, not guidance benefits or costs;
  reject incompatible checkouts and paid execution.

- Fix evidence routing in the built-in default core for all default-core
  conversations: use `ConversationHistory` when available for exact retained
  conversation and tool-result values, including identifiers; keep `RunHistory`
  for settlement and interrupted-work recovery and `SessionHistory` for prior-run
  tool-lifecycle evidence. Custom souls are unchanged.

- Add capability-matched exact-value retrieval guidance to nonempty continuity
  packs, within existing budgets, and resolve history-tool projection routing
  per request, preserving `SessionHistory` when it alone is available.

- Add opt-in offline continuity lookup mechanics with a frozen soul, measured
  call/byte budgets and content-free retrieval witnesses; keep recall-only
  prompts and confirmations unchanged and refuse paid lookup runs.

- Add a compact rolling recording meter and visible, seekable voice-note
  waveforms to the web console, with transcript captions beneath sent audio and
  accessible playback controls. Keep Stop and playback controls aligned as a
  recording becomes an attachment. Keep multi-minute waveform previews useful
  with bounded preview transfers and recording controls visible while scrolling
  files; do not expire Play while queued. Keep preparation and stored text
  unchanged.

- Give never-offered, host-attested owner paragraphs a bounded first claim on
  continuity extraction space once a prior ledger exists, under unchanged
  fitting limits and offer retirement. First-ledger fitting is unchanged;
  source availability does not guarantee representation or recovery.

- Keep the newest owner corrections a continuity pack would show when a derived
  ledger is also rendered: ledger space is now charged to middle owner history,
  not to the newest owners, within unchanged pack and ledger bounds. Packs
  without a shown ledger are unchanged, and an oversized ledger's omission is now
  disclosed in the pack.

- Keep recording controls owned by their capture operation when an older audio
  attachment retry settles after cancellation; cancel pending attachment work
  without reviving removed audio. Keep failed-audio Retry/Remove controls visible
  on mobile, and admit same-tick recorded submissions only once.

- Record audio from the web composer’s paperclip menu as ordinary removable,
  retained attachments. Stop only stages audio; normal Send combines text/files
  with bounded serial transcription, Send-time settings/UUID capture and exact
  receipt retry. Preserve owned new-thread creation/navigation and newer drafts;
  remove the fixed 120-second recording cutoff while retaining byte/resource
  limits. Deprecate the no-longer-emitted `voice.maxSeconds` bootstrap field.

- Prioritize first offers of short, host-attested owner paragraphs during
  continuity ledger selection, without changing source authority, fitting
  budgets, oldest-first fairness or tool-source diversity limits.

- Fix continuity benchmark steers to carry owner-bound web attribution across
  ledger and pack arms; corrected results are not directly comparable with
  archived runs. Keep empty-ledger trials valid when owner or tool pack evidence
  was injected, without accepting absent evidence.

- Clarify continuity extraction of changed states, evidence order and identifier
  roles within existing limits, without promoting suggestions into commitments.

- Add versioned holdout v2 family-clustered, conversation-paired quality gates,
  tighten-only skew bounds (pack 97%, native/benefit 95%), a 128-families-of-2
  per-corpus layout, model-scoped
  eligibility reports, and random-family joint-power/null-calibration simulations.
  Use 97% for the tiny pack margin after lumpy-error calibration rejected 95%.
  Count substantive hedges as wrong without changing scorers; require raw text
  for pure abstentions and keep incomplete-arm rates null.
  Keep cold-rebuild descriptive; reject incompatible v1 registrations.

- Let continuity-ledger extraction follow the turn's effective primary model
  before fallback, while preserving the explicit `upkeep.extractionModel` pin.
  Model/auth/cap preflight skips without reserving or suppressing later upkeep;
  it shares the completion's 60-second deadline, reserving only when at least
  30 seconds remain. Request credential/pricing
  overrides follow the answer route without leaking outer delegate accounts.
  Switching models changes extraction cost and account quota use; private-to-cloud
  switches may send up to about 128k tokens of retained evidence to the new model.
  Switching to Codex can select extraction without a wire cap unless
  `requireRequestCap` is set. To keep the old fixed extractor, set
  `extractionModel` to the previous `runtime.model`. Upkeep stays off by default,
  with unchanged budgets and no upkeep on native prepared modelSwitch routes.

- Add opt-in deterministic v2 continuity benchmark scoring and a read-only
  archived-answer re-score CLI; keep legacy scoring and study decisions unchanged.

- Fix the vulnerable `node-forge` dependency in the managed sandbox runtime by
  updating its pinned version to 1.4.2.

- Let registered holdout studies pass with at most 1% missing slots per arm only
  when every worst-case completion gate passes and controllers are admissible.
  Preserve complete-data results, established failures and power semantics.

- Add provenance-verified holdout auditing, blinded independent reviewer imports
  and deterministic final reports. Require complete hash-bound adjudication for
  acceptance; preserve agreed findings and limit adjudication to disputed flags.
  Handwritten totals and standalone aggregation cannot certify.

- Add root-bound holdout shard authorization, interrupted-upkeep accounting,
  validated joins and provider-free offline proof tooling.

- Add registered holdout benchmark shards, conversation-cluster decision statistics
  and deterministic power analysis without changing runtime behavior. Use the
  512-conversation design, retain established failures with missing data, and bind
  audit inputs and pin approved gates while suppressing offline measurement decisions.

- Add independent fictional benchmark corpus authoring, deterministic generation,
  lexical overlap checks and hash-verified freezes without changing runtime behavior.

- Show continuity upkeep (off by default) once in live, reloaded and replayed
  console totals, running cards and per-model slices. Keep unknown spend partial
  with its known subtotal, and reconcile benchmark reported costs separately from
  reservations. Keep status-only upkeep skips out of billed and partial totals.
- Retry transient SQLite contention while preparing continuity upkeep rather
  than treating accounting-export locks as permanent ledger corruption.

- Cache upkeep namespace normalization at local acceptance boundaries, keep
  session mapping filesystem-free, and forward waiting failure/cancellation
  after an injected recorder's pending commit rejects.

- Bound recorded-run upkeep enrichment to evidenced runs and one namespace scan;
  preserve no-upkeep session totals and custom-recorder recovery semantics. Keep
  local accounting paths/storage identifiers out of forwarded channel metadata,
  and recognize symlink aliases of local artifact namespaces.
- Include enabled extraction overrides on other providers in provider-usage quota
  snapshots and refresh scope. The new `continuity_upkeep` auth usage kind and
  its web/TUI consumers ship together in the same lockstep release.

- Fix continuity benchmark degradation and overrun reporting, and reconcile
  pre-dispatch reservations by identity without changing runtime behavior.

- Show cited host source order in continuity ledger entries and extractor inputs
  without reordering stored entries or treating prose as chronology evidence.

- Fix continuity benchmark integrity checks to reject ineligible preparations,
  distinguish released non-invocations, and avoid double-counting unknown usage.
  Keep extraction kind guidance generic and disclose its evaluation limitations.

- Keep received continuity facts without inventing owner decisions: relabel new
  decisions lacking owner citations as marked artifacts and count the relabels.
  Clarify pending work, reminders and historical facts without changing ranking.

- Keep continuity benchmark probes after degraded upkeep stages, while rejecting
  broken boundary/journal/injection protocols and separately charging unknown
  usage at full catalog reservations (not an invoice guarantee).

- Keep valid continuity facts when an unverified action status needs a host
  downgrade, and preserve identifier roles with bounded, verified cited context.
  Integrity errors still reject the whole response; upkeep remains opt-in.

- Bound continuity accounting retries and keep slow exports off admission replies.
  Preserve pending origins until observed, reject invalid recorder namespaces
  before admission, and include upkeep cache categories in benchmark spend gates.
  Deduplicate degradation notices, bound failed evidence, service timed retries,
  and keep secure-journal writes and graceful ownership release during shutdown.
  Back off storage-write failures, keep recoverable pending work warning-free,
  and acknowledge active recovery requests before closing the writer.

- Add separate, content-free continuity upkeep accounting with durable journal
  recovery, immutable per-operation companions and origin-run retention. Keep
  cache categories and unknown usage distinct; raw run usage/cost fields remain
  inference-only and upkeep remains disabled by default.

- Include continuity upkeep once in inclusive recorded and session costs, retaining
  known subtotals and explicit partial tokens when usage is missing. Preserve
  origin-run receipts through failures, cancellation and failover, and expose
  enabled upkeep's effective extraction model in doctor and auth discovery.

- Rank complete bounded history scans for opt-in continuity upkeep, greedily fit
  cited-only ledger deltas, and allow valid uncited evidence one remaining offer
  within the shared two-offer ceiling. Keep scan exhaustion zero-call and the
  disabled deterministic-pack path unchanged. Suppress repetitive ID/amount-shaped
  templates and balance source records, tool heads and interiors without semantic
  annotation cues.

- Seed legacy continuity representation into shared offer accounting so progress
  reaches later pages; isolate corrupt retirement scopes during retention.

- Keep continuity upkeep purchases bounded across sparse retirement and restarts
  with exact shared offer counts and verified contiguous cursor advancement;
  preserve chronological selection and default-off behavior.

- Accept well-formed empty continuity deltas as accounted analysis without
  republishing or losing the prior ledger; require explicit coverage IDs.

- Add three genuine progressive ledger benchmark boundaries with per-extraction
  reservations and fresh-process preparation before read-only probes.

- Skip empty optional continuity evidence without adding a blank user turn to
  cold native-session seeds or empty replay replacements.

- Deduplicate fully replayed owner runs after reload, reserve cold continuity
  space for finalized tool outcomes, and distinguish requests from completed
  actions; retain partial or unproven overlap without guessing.

- Keep effect-like cold continuity outcomes to their first complete paragraph
  when it fits 512 bytes, so the tool reservation also reaches the oldest reads;
  skip reads whose retained head is only a redaction marker.

- Keep warm clean-break continuity seeds independent of tool count and within
  their actual replay budget; preserve prepared tool history when a later
  projection read fails.

- Keep cold continuity packs below the compaction trigger, omit history-free
  packs, invalidate purged snapshots across retries, and avoid duplicating
  finalized tool evidence in the cold projection. Preserve healthy evidence
  when another retained payload is malformed.

- Keep opt-in continuity upkeep purchases durable across crashes and restarts,
  fencing stale writes and recording provider outcomes before publication. Allow
  one 128k-input bootstrap per conversation scope, then 64k-input increments;
  only explicit reset clears the bootstrap marker. Match confirmed benchmark
  reservations to bootstrap limits and keep interrupted unreported usage unknown.
  Upkeep stays off by default.
- Preserve opt-in continuity ledger entries across bounded progressive upkeep,
  with durable source cursors, conservative correction status and shared rendered
  capacity checks. Advance past oversized evidence without paid calls, bound
  metadata per conversation and shared retention quota, bound deferred re-offers,
  and erase only affected upkeep fingerprints on purge. Preserve paid outcomes
  through purge or quota pressure and bound reconstruction after invalidation. Keep prior
  ledgers on capacity gaps and upkeep off by default.
- Add opt-in boundary continuity ledgers with source-validated derived entries,
  purge-cascaded lineage, bounded one-call upkeep and ledger-first packs. Keep
  upkeep off by default; expose strict request caps and Codex stream-abort limits.
  Bind configured credentials, suppress repeated failures and preserve uncited
  owner rules. Preflight inherited text and shared quota, mark mixed-source claims
  and incomplete compact coverage, and retain paid failed-checkpoint accounting.
  Fit oldest unrepresented evidence within ledger bounds and reject oversized
  serialized entries before publication. Report content-free ledger failure codes
  and allow explicit private capture in fictional benchmark diagnostics. Require
  extraction prompts to request byte-exact bare identifiers, not labelled prose,
  and explicit cited-ID coverage rather than numeric prefix claims. Keep benchmark aggregation execution-free.

- Add real deterministic cold-pack benchmark arms, paired with recording-only
  and legacy cold-rebuild controls; offline contracts check actual provider
  contexts without measuring paid model quality.

- Clear continuity conflict diagnostics with purged evidence, recover same-scope
  interrupted purge writes despite wall-clock rollback, and validate SQLite
  integrity before applying pending privacy purges.

- Bound continuity purge journals per scope, drain owed SQLite-only purges even
  when an artifact-root mismatch blocks capture, and report pending or invalid
  journals without disrupting tool-history persistence. Disabled continuity
  leaves owed purges at rest until re-enabled or session storage is purged.

- Keep reset and retention purges durable through continuity writer outages;
  suppress affected history until the owed purge succeeds, and let inactive
  stranded preparations expire with canonical age and quota retention.

- Turn conversation continuity on by default, with policy-gated
  `ConversationHistory` retrieval. Set `runtime.session.continuity.enabled` to
  `false` to opt out and keep legacy capture/storage behavior. Before first
  starting this release, stop older writers and back up the tool-history store:
  default-on capture upgrades it to v3 in place, older binaries refuse it, and
  rollback requires that pre-upgrade backup. Continuity publication borrows the canonical
  conversation owner, keeps preparations hidden, and recovers interrupted
  acknowledgements before another mutation. Re-enabling after an off interval
  abandons stale preparations with explicit coverage gaps, not permanent blocks.
  Reset purges evidence; canonical age/quota eviction clears summary pins,
  which protect retained evidence but do not lease canonical conversations.
  Sidecar outages warn and degrade evidence coverage, not canonical publication
  or fence cleanup; skipped bounded/quota capture records content-free gaps.
  Unavailable summary preparation never blocks compaction on any trigger.
  Unfinished assistant accounts remain reconstruction data, not retrievable
  completed-answer evidence. Portable summaries reserve storage before compaction;
  awaitable recording and exact native-checkpoint recovery retain them without
  repeating a summary call. `ConversationHistory` search/get now follows normal
  wildcard/deny policy in configured harnesses and controllers, with scoped,
  digest-bound UTF-8 navigation and explicit incomplete/redacted evidence;
  enabled capture omits nested retrieval bodies. SessionHistory keeps its
  prior-run contract.
- Distinguish host-attested owner quotations from unknown history using existing
  admitted input identities, without adding a channel contract. Archive completed
  turn evidence before canonical message truncation; anonymous steers and recovery
  without an original host stamp remain unknown, never renewed approval.
  Unattested user quotations have a neutral user kind; imported context is
  labelled separately from generated assistant text.
- Retain permitted successful tool text under the existing conversation owner;
  publish it atomically with finalized lifecycle receipts, independently of
  clipped lifecycle JSON. Current-run retrieval never exposes a partial stream
  or uses an unowned custom-store fallback.

- Report conversation continuity in `validate`/`doctor` and
  `restart --clear-sessions`. Doctor accepts the v3 tool-history store with the
  same ownership, mode, journal and integrity checks as v2, and reports
  continuity records, tombstones, pins, retained text bytes, and committed,
  unresolved and abandoned generations. Unresolved generations and
  quota-degraded continuity are `waiting`; abandoned coverage gaps are
  informational only. Missing continuity tables or a schema newer than v3 are
  errors. Clear-sessions output adds the same counts
  for a v3 sidecar. v2 stores are reported as before.

- Fix detached `Agent` and `AgentManage` completions to save full final results
  and lead completion wakes with their artifact paths; report persistence failures
  explicitly and preserve ordinary prose and JSON syntax during output redaction.

- Keep the conversation composer docked when expanding background-agent jobs;
  prevent focus from scrolling the conversation's structural container.

- Let native `Agent` children recover provider connection and stream outages
  within a per-request window (`subagents.providerRetryBudgetMs`, default two
  minutes). Keep parent turns and Bedrock on their existing policy, ordinary
  throttling on short header-aware retries, and never replay tools. Zero restores
  legacy policy; inherited `piMaxRetries: 0` disables all request retries. Report
  bounded request-attributed diagnostics on request failure. Resends can
  duplicate provider billing; the window is not a hard request timeout.

- Add an absolute proactive compaction ceiling, `runtime.compaction.maxInputTokens`,
  on by default at 200,000 tokens for every agent. The trigger is now the lowest
  of the ratio trigger, the safety-headroom trigger and this ceiling. Windows up
  to about 222,000 tokens are unchanged. Larger windows, such as 272k, 400k and
  1M, compact at about 200k instead of near 90% of the window, so conversations
  compact more often and the prompt cache is rebuilt after each compaction. It
  is a soft trigger: it never refuses a request, reports `context_limit` or
  changes the usable window. If fixed request overhead leaves no room to drain
  beneath it, the ceiling is raised for that run. Set a larger value per agent
  to compact later, or `"maxInputTokens": 0` to keep the previous ratio-only
  trigger.

- Add retained-versus-reconstructed context facts to session boundaries and
  separate retained resumes from prompt-cache reseed diagnostics.
- Fix automatic memory recall echoing earlier status from the same logical
  conversation when source provenance is known; keep explicit recall unchanged.

- Fix body parsing, HTTP fetch and schema-validation denial-of-service
  vulnerabilities in the framework and bundled web apps. The managed sandbox
  runtime retains its pinned schema library pending an upstream-compatible fix;
  its validation is limited to host-generated sandbox settings.
- Let settled failed persistent children continue the same native context after
  recovery certification, ownership release and explicit `AgentManage` inspect/ack;
  keep unknown/lost continuity blocked and re-check partial work on continuation.
- Fix child runs ignoring configured provider retry and transport policy,
  including explicit zero retry/delay values and per-call model overrides.

- Fix MCP SDK security vulnerabilities. HTTP and SSE MCP clients now reject
  cross-origin redirects; configure the final endpoint URL for servers that
  redirect to another host or port.
- Add a versioned console API schema, route manifest, typed SSE payload map and
  validated JSON fixtures for native clients, pinned to `@mono-agent/web` versions.
- Add an opt-in conversation-continuity benchmark that replays four fictional
  multi-session conversations through the production configured harness and
  probes what survives native resume, a cold model-change rebuild and one or
  two proactive compactions. Offline contract mode is provider-free and CI-safe;
  paid mode requires a confirmed plan and refuses to run under CI.
- Harden the continuity benchmark with a seeded generator of long fictional
  traces (80–120 turns, 64–96 tool results of 8–64 KiB, multiple steers,
  superseding corrections, out-of-window identifiers and a redaction case),
  per-sample pressure checks, a default 200k ceiling arm, a restart + model
  switch + compaction arm, and a promptless mid-trace compaction. Planned
  continuity-state arms are declared but refuse to run until available.
- Measure retained conversation evidence in the continuity benchmark: pin
  continuity off in every pre-existing arm, add store arms that offer
  `ConversationHistory` on healthy in-place forks, record per-sample tool use,
  and count degraded-store samples as invalid trials.
- Keep test and benchmark agent-root leases in isolated homes, and release
  continuity benchmark runtimes during teardown.
- Reclaim sampled abandoned agent-root leases after host startup when their
  verified root is absent and their owner is provably dead; retain legacy,
  live and uncertain leases without delaying startup for the sweep. Skip
  maintenance outside Linux's initial PID namespace or when its identity
  cannot be verified.
- Fix a race where two processes reclaiming the same crashed agent-root lease
  could both end up owning that agent root. Agent-root lease changes now pass
  through an owner-only `.mutation-gate.sqlite` file in
  `~/.mono-agent/agent-root-leases/`; a held gate reports a distinct
  "updating agent-root ownership" retry error, and an insecure or modified
  gate fails closed. Every owner lock now moves a wrongly displaced live lock back. Older
  binaries can still trigger the original race until they are upgraded.
- Apply the same stale-lock fix to host web-request coordination: its lock now
  passes through `~/.mono-agent/web-control/.mutation-gate.sqlite`. A gate that
  stays busy through the two-second lock wait, or an unsafe gate, returns the
  existing `coordination_unavailable` outcome.
- Apply the same stale-lock fix to every remaining owner lock: launchd lifecycle
  and shared log locks, runtime publication barriers, the background worker
  lease, the managed runtime and SRT install locks, and the process-job registry
  and state locks. Each uses a `.mutation-gate.sqlite` beside its lock; a gate
  that stays busy is reported as the lock's existing "held" or "unavailable"
  outcome, and an unsafe gate fails closed.
- Keep the source conversation of new memories durably: BuJo capture, Remember
  and completed-turn summaries add optional `source_session` metadata to their
  daily bullets, which survives reconcile, restart and rebuild. Memories without
  a known source conversation stay recallable but are labelled `source
  conversation unknown` in automatic recall and `MemoryRecall`; known
  same-conversation hits stay suppressed. Memory health reports an index
  session that disagrees with the daily file. Daily files that are not
  rewritten stay byte-for-byte unchanged and are not backfilled; an older
  release that rewrites a daily file drops the metadata.

- Add default-on deterministic continuity packs at cold conversation rebuilds,
  within target headroom and without model calls. Set
  `runtime.session.continuity.packEnabled: false` to keep recording and retrieval
  without injection; historical evidence never renews approval.

## 0.26.0 — Owned Pi harness, renamed packages and core cleanup (2026-10-20)

- Keep totals unknown when any contributing cost is unpriced, and show known
  spend separately, including unpriced runs without subagents (formerly $0.00).
  Cost totals are now nullable across public contracts; strict TypeScript
  callers must handle null. Upgrade agent/web binaries together. Older binaries
  must not run against an upgraded state root; rollback requires restoring a
  pre-upgrade backup.

- Fix `@mono-agent/turn` declarations to include absent pricing, metrics,
  transcript, filesystem-change and session values, and accept supported
  omitted/defaulted arguments. Strict TypeScript callers may need new null or
  undefined checks. Results and tool contexts can carry explicit `undefined`
  (including `RuntimeResult.failureKind`, `ToolContext.workspace`,
  `toolEnvironment`, `persistArtifact` and router `sessionTurnReconciliation`);
  exact-optional assignment targets must admit it. `createPiOAuthApiKeyResolver`
  now guarantees `readCredential`, `modifyCredential` and `deleteCredential`;
  doubles typed as this factory must return all three methods too.

- Fix model-router fallback with detached conversation history and no `messages`,
  allowing backup models to use the replay instead of crashing.

- Build and ship `@mono-agent/turn` runtime and declarations together from `dist`,
  preserving all eleven public entries.

- Remove the deprecated `piToolParallelismMode` key (breaking config/API change).
  Migrate `piToolParallelismMode: "one-at-a-time"` to
  `piToolExecutionMode: "sequential"`, and `piToolParallelismMode: "all"` to
  `piToolExecutionMode: "safe-parallel"` (or omit it for the default).
  The old key is rejected even when the new key is also supplied.

- Add the SDK-free `@mono-agent/channel-telegram/conversation` entry for routing
  Telegram chat and forum-topic destinations.

- Rename the conversation harness APIs to `ConversationHarness*`,
  `createConversationHarness`, and `createConversationResponder` without aliases.
  Use `ConfiguredConversationHarnessOptions` and
  `createConfiguredConversationHarness` for app composition. The error names
  `AgentHarnessError` and `AgentHarnessFailureError` become
  `ConversationHarnessError` and `ConversationHarnessFailureError`. The
  invalid-harness diagnostic becomes
  `createConversationResponder requires a harness with run().` Error codes,
  other messages, configuration, and persisted conversation bytes stay unchanged.

- Curate `@mono-agent/turn` into eleven public entries: import expert AI and
  native-session administration from `/ai`, and direct tools/context from
  `/tools`. Retire file-shaped AI/agent subpaths without aliases. Rename
  `RuntimeAdapterError` to `TurnHostError` in `/host/config`, including its
  intentional `Error.name` change; codes, details and message text stay intact.
  Existing diagnostic strings remain readable and are not rewritten.
  Remove unused `estimateFixedOverheadTokens`, `ripgrepMissingMessage`,
  `excludedGlobArgs`, `normalizeGlobPattern`, `formatSearchLines`, `capLines`,
  `excludedPathSummary` and `cachedRgPath` exports; `resolveRgPath` remains in
  `/tools`.

- Add `@mono-agent/memory/health-metadata` for ordered health issue codes
  without loading SQLite, the memory store, or provider SDKs.

- Preserve tool argument validation across provider-schema adaptation and keep
  compaction billing separate from ACP context occupancy; omit unpaid local
  summary rejections from the web cost breakdown.

- Fix fallback context fit and strict-provider tool schemas without replaying
  side effects, and report provider-serialized effective reasoning effort.
- Reject summaries without useful output headroom before any provider call,
  with explicit zero-cost accounting and unchanged-failure suppression.
- Include reported compaction spend in run totals and a separate web cost line,
  including rejected summaries and bounded manual-compaction receipts.

- Fix repeated long-context summary failures with independent compaction effort,
  adaptive reasoning headroom, and configurable unchanged-failure suppression.

- Remove unused public exports and dead helpers from `@mono-agent/contracts`,
  `@mono-agent/config`, `@mono-agent/turn`, `@mono-agent/conversation`, and
  `@mono-agent/app` without compatibility aliases. Keep documented extension
  APIs and existing entrypoint paths; configuration and runtime behavior stay
  unchanged. Remove the inert `preferAppPluginInstall` composition option.
  Import `NoopRunRecorder` from `@mono-agent/observability` instead of
  `@mono-agent/conversation`.

- Fix `FinishSilently` on host notification turns that consume additional
  process-job completion wakes, including project/tag-prefixed web wakes with
  host admission proof; keep user or unknown live input visible and retry empty
  replies when silent completion cannot be certified.

- Fix tool history lock contention on macOS reporting `deferred` instead of
  `failed`. The writer now bounds its 200 ms SQLite lock wait by elapsed time,
  so timer coalescing under lower-priority scheduling no longer stretches it
  past the foreground ceiling or stalls later lifecycle writes for seconds.

- Fix turns failing on transient provider drops after a response started, such
  as Codex `WebSocket error`, `WebSocket closed …` or `WebSocket stream closed
  before response.completed`. Re-send only that assistant request, up to three
  times (1 s/2 s/4 s), including on primary-only durable Web turns. Never re-run
  a tool, and never retry auth, quota, context, safety or validation errors.
  Keep the failed partial's usage billed and its error journaled, report each
  retry as a `provider_request_retry` warning, and name the attempt count when
  all attempts fail. `providers.piNative.piMaxRetries: 0` disables it; provider
  checks and summaries stay single-shot.

- Fix nested compaction blocking completed conversation turns and wake-ups.
  Recover their pending publication without replaying tools, and account the
  last closed operation when an interrupted turn has nested operations.

- Fix failed manual compactions blocking later conversation turns, recover
  affected no-op compactions safely, and avoid duplicate wake-up compactions
  during agent discovery refreshes.

- Name `runtime.session.root` when `validate`, `config` or startup meets the old
  `providers.piNative.piSessionsRoot` key, instead of reporting a generic
  unknown key.

- Remove the old workspace package names in a breaking rename, with no aliases.
  Update imports, dependencies, and plugin configuration using the table below.
  Old names in `channels.plugins[].package` fail validation with an explicit
  `was renamed to` error naming the replacement, before package loading.
  CLI bins, symbols, config keys, channel IDs, and persisted formats stay unchanged.

| Old package | New package |
| --- | --- |
| `@mono-agent/agent-app` | `@mono-agent/app` |
| `@mono-agent/agent-harness` | `@mono-agent/conversation` |
| `@mono-agent/agent-runtime` | `@mono-agent/turn` |
| `@mono-agent/agent-contracts` | `@mono-agent/contracts` |
| `@mono-agent/slack-adapter` | `@mono-agent/channel-slack` |
| `@mono-agent/telegram-adapter` | `@mono-agent/channel-telegram` |
| `@mono-agent/openai-api-adapter` | `@mono-agent/channel-openai-api` |
| `@mono-agent/operator-adapter` | `@mono-agent/channel-operator` |
| `@mono-agent/cron-adapter` | `@mono-agent/trigger-cron` |
| `@mono-agent/webhook-adapter` | `@mono-agent/trigger-webhook` |
| `@mono-agent/whatsapp-adapter` | `@mono-agent/channel-whatsapp` |
| `@mono-agent/messenger-adapter` | `@mono-agent/channel-messenger` |
| `@mono-agent/a2a-adapter` | `@mono-agent/channel-a2a` |
| `@mono-agent/agent-orchestrator` | `@mono-agent/orchestrator` |


- Remove `@mono-agent/runtime-adapter` (breaking): import host construction,
  config helpers, contracts, and sandbox support from
  `@mono-agent/turn/host`, `/host/config`, `/host/types`, and
  `/host/sandbox`. Keep direct kernel helpers at their canonical runtime or
  contracts entrypoints; see the exact import table in the runtime migration
  guide. Remove `resolveRuntimeBridge`, `generatePiNativeResponse`, and
  `piNativeRuntimeBridge`; use `resolveEngineTurnAdapter`,
  `generateEngineTurnResponse`, and `engineTurnAdapter`. No compatibility
  package or aliases remain; behavior, storage formats, and protection stay
  unchanged.

- Add Pi's refreshed model catalog, including Claude Haiku 5.5 with native effort
  levels and long-prompt pricing. Azure routes now also cover Foundry Chat
  Completions and DeepSeek V4 Pro.
- Rename built-in Azure routes to `azure:<model>` (breaking config change):
  `azure-openai-responses:<model>` no longer resolves. The `AZURE_OPENAI_*`
  environment variables are unchanged.
- Keep stored sessions and single-shot provider checks and summaries unchanged
  with Pi 1.2.0. Allow Anthropic's preferred strict tools to downgrade only after
  a definite schema-limit rejection; never repeat a started response that way.

- Reject renamed sessions-root configuration before a clear-sessions restart can
  stop the worker or delete history. Refuse pre-release storage during startup
  and validation, and report it as a terminal storage safety failure rather
  than retrying providers or falling back.

- Rename durable storage to sessions (breaking config change): move
  `providers.piNative.piSessionsRoot` to `runtime.session.root`, and replace the
  programmatic run option `piSessionsRoot` with `sessionsRoot`. Old names fail
  explicitly, naming the replacement; no deprecated aliases are accepted.
  Session journals, locks and aliases now live directly under the root. Roots
  containing `mono-v2/` from pre-release builds are refused without modification;
  restore a backup or remove that directory only after checking it is not needed.
  Rename the permissions warning to `sessions_root_permissions_tightened`.

- Fix a parent-stopped background subagent whose late result kept its session
  context staying blocked in recovery, with its process job holding a running
  slot, when registry writes were slow. The late result now settles with its
  final resumable outcome, and reopening the agent repairs instances already
  stuck this way. Late results without proven context still require recovery,
  and no tool is ever re-run.

- Report interrupted Web turns and wait for the user instead of starting an
  automatic paid turn. Carry recovery advisories once into the next explicit
  user turn; leave background-job completion delivery unchanged.

- Use provider SDK pre-response retries sized by `piMaxRetries`, including
  connection losses before response headers. Keep started streams from being
  repeated by that layer and disable driver retries; configured router rules
  still apply. Codex can fall back from websocket to SSE independently of the
  retry budget. Force single-shot SSE for provider checks and summaries.

- Let the first model switch proceed while unrelated conversations are active
  or have damaged recovery data, preserving their ownership and evidence.

- Let cancelled admissions stop waiting for pending-turn drain locks before
  recovery publication starts.

- Limit legacy session header reads to matching filenames for individual
  session creation, lookup, import and retirement.

- Keep history owners protected on inconclusive process probes, and retry
  transient self-identity failures.

- Fix concurrent durable A2A record reads during acceptance and expiry
  compaction. Keep active dispatches in doubt and expired keys permanently
  bound without rejecting safe atomic replacements as unsafe state.

- Add canonical `resolveEngineTurnAdapter`, `generateEngineTurnResponse` and
  `engineTurnAdapter` runtime exports. Keep dispatch lazy and retain
  model-reference validation.

- Keep live macOS owners of locks, leases, process jobs and subagents after a
  calendar-clock step or a timezone change. Record the boot-session UUID and
  UTC process start on macOS, bound its probes to five seconds, and reclaim
  only on `ESRCH` or proven PID reuse; signals still need an exact match.
  Keep writing unchanged v1 records on Linux, Windows and other platforms.
  Add `isProcessIncarnationLive()` and accept v1 and v2 in
  `processIncarnationFromJson()`. Lock records and web-control leases keep the
  old `incarnation` beside a new `stableIncarnation`, so older binaries never
  treat new owners as ownerless; they keep their own clock and timezone
  weakness, so stop older agents and CLIs while upgrading on macOS.
  Process-job state fails closed for older binaries, so stop upgraded agents
  before rolling back. Hold live owners recorded by older
  macOS binaries by PID, and name the lock path and PID when one blocks.

- Add engine execution and storage to `@mono-agent/turn` through
  `/engine`, `/engine/sessions.js` and `/engine/owned-fs.js`. Runtime storage
  capabilities and journal formats stay compatible. Keep Pi AI and Pi Agent
  Core exact-pinned together in the runtime.

- Keep Pi-native execution on Pi 1.x through `@mono-agent/turn/engine`,
  with
  versioned native journals and distinct logical turns/execution operations.
  Import idle legacy main-branch context; reopen still aborts old operations
  and model-change retirement remains destructive outside durable model
  switching. Support large native records and journals with kernel-backed writer
  exclusion and safe retired-lock cleanup. Resume interrupted idle legacy
  imports without deleting published context when source archival fails. Adopt
  owned legacy 0755 roots safely, retain only selected v3 parent context, and
  retire matching archived evidence. Reclaim crashed native creations and warn
  once when legacy root access is tightened; fail closed rather than salvage
  stale legacy evidence behind unreadable native state. Treat transiently
  missing journals as absence and writer-owned creation stages as busy. Refuse
  unreadable native catalogues without retiring or cold-replaying a turn. Freeze
  storage formats and deterministic journal identities: the first durable turn
  writes session journals, `.pending-turns` and the new canonical history
  format. Older binaries must not run against that root; rollback requires
  restoring a backup.

- Add protected host and persistent-subagent native turn descriptors; bind
  journal ownership append-only for opted-in coordinated native recovery. Fsync
  native admission/outcome boundaries before effects, fail terminally on
  poisoned storage, project idempotent interruption evidence without tool
  replay, and replay exact durable compaction checkpoints without new summary
  calls. Exclude aborted draft calls from provider repair pairs, account
  interruptions per operation and suspended work without resuming it, preserve
  validation/host contract classification, and cache repair projection for long
  sessions. Preserve every file-fsync effect barrier while avoiding repeated
  directory fsyncs, immutable-envelope reads and unchanged-journal scans;
  invalidate cached identity/state on mutations and roll resumed provider
  suspensions back as unreceipted failures.

- Add explicitly opted-in native turn bindings, minimal final-result seals and
  indexed evidence matching for host reconciliation, without changing legacy
  host history policy. Share import/reopen interruption accounting so suspended
  and last-closed operations retain accurate evidence without replay. Preserve
  opted-in failed/cancelled/limited native turns without destructive rollback;
  expose storage-only reconciliation through owned runtime wrappers and require
  protected host acknowledgement before routed stateless detachment. Canonical
  dirty-turn adoption uses the owner-held host transaction for coordinated
  native recovery; custom runtime owners opt in through an explicit
  reconciliation capability. Private per-run memory completion runtimes expose
  neither recovery seam.

- Fix public `createConfiguredAgentRuntime` to forward optional legacy
  `recoverSession` under its ownership lease, enabling existing receipt recovery
  for embedders.

- Add owner-held, storage-only recovery for coordinated native host turns and
  manual compaction. Durably admit canonical inputs before dispatch/steering,
  preserve cancellation and detached-attempt claims, and commit whole matched
  native turns once through bounded canonical v3 receipts. Read v1/v2 histories
  without migrating on load. Report interrupted work and wait for a new message;
  recovery never calls a model, tool, summary or continuation. Bound and drain
  inactive pending owners without deleting unresolved evidence. Keep private
  wake bodies, delivery keys and memory-only owner text out of pending inputs;
  reset and authorized retention clear matching generations. Older binaries must
  not share upgraded roots; rollback restores a pre-upgrade backup. Keep host
  enrichment, silent-completion annotations and capture times on live commits.
  Require explicit runtime ownership before enabling reconciliation, preserve
  pre-dispatch failure categories and rotate overridden native success to a cold
  epoch. Publish pending inputs atomically and let poisoned owners remain
  protected without blocking unrelated draining or reset. Clear torn pending
  input at known logical reset coordinates and report the count of
  unattributable remnants instead of silently claiming complete cleanup. Report
  damaged pending recovery data with repair guidance, not another-send advice,
  and reject invalid native mutation IDs asynchronously. Store durable markers
  for interrupted `AskUser` questions, not quoted notice text; the next explicit
  Web user turn includes interrupted-question and unapplied-message notes.
  Answer interrupted questions in a new message, never by reviving or
  replaying the tool. Report admitted messages not confirmed as applied once on
  recovery; do not replay them, and resend them if still needed.

- Add owner-held canonical native history, strict managed-root authority and
  ready-only native model-switch publication with measured retained-evidence
  quotas. Keep pending switches host-only. Publish exact cold replacement epochs
  without freezing rejected tails,
  and make reset/retention cleanup restartable through native journals, handoffs
  and crash storage. Keep unrelated owners progressing and reserve capacity
  before mutation, including when native victims are busy. Keep configured
  switching behind the Web-only opt-in; older writers must stay stopped and
  rollback requires restoring consistent backups. Bootstrap drops vanished
  pending entries, names damaged artifacts and preserves operational filesystem
  errors and causes. After root bootstrap, switches can run alongside unrelated
  active conversations and isolate unreadable sibling history. Settle durable
  turns under small staging quotas. Admission checks only the current journal
  header, independently of stored conversation count; aggregate history and
  staging quotas are checked at commit and retention. Unowned legacy damage does
  not block new durable conversations, and removed obsolete switch state is not
  owner damage. Reject guarded projection data without journal host authority
  and native replacements in deletion intents. Stop retention maintenance if
  native cleanup cannot regain the root lock; retain failed deletion intents for
  recovery and prune later free victims only while root ownership remains
  intact. Isolate pre-publication cleanup to the committing owner and keep
  foreign cleanup failures diagnostic. Replan around busy victims, keeping
  markerless ready switches fenced without blocking authority issuance or
  recovery. Keep daily rollover live at capacity by reusing the held logical
  claim for older inactive days and preserving mixed-history LRU order; resume
  interrupted same-owner daily deletion before reserving new history. Share
  capacity footprints within each root transaction, avoid sibling-claim probes
  within quotas, and refresh footprints after canonical changes or unlocked
  native I/O. Finish already-started accepted native references during
  owner-held recovery without initiating an unstarted switch. Preserve legacy
  retirement-fence failures on unmarked roots. Ignore unrelated names in
  pending-turn and model-switch folders; keep damaged entries charged and never
  delete or evict them, refusing only their owner with `ERR_OWNED_FILE_DAMAGED`.
  Keep damaged lifecycle intents charged and protected without refusing
  unrelated conversations.

- Require a host-authorized guarded native header before opt-in v3 writes.
  Reject old native readers and deletion before torn-tail repair on guarded
  journals; preserve record bytes, paths and standalone defaults. Canonicalize
  authority bytes. Validate explicit C/D deletion dispositions on all journals
  and prevent memory metadata from forging or demoting header authority. Fail
  older catalogue listing and legacy import closed for roots containing a
  guarded journal. Require explicit host C/D authority for guarded deletion,
  separate cancellation context from authority in deletion overloads, and
  forward guarded retirement options. Keep default session payloads unchanged;
  require stopped older binaries and backup restoration for rollback.

- Add opt-in native evidence projection, structured handoff proposals, explicit
  context budgets, no-tools summary production and preserving session
  detachment. Keep default session payloads unchanged; native session state is
  not reused across models. Require stopping older writers before opting into v3
  writes.

- Add opt-in native current-handle authority and inherited request projections,
  preserving predecessor evidence through composed compaction and refusing
  cached-handoff budget overruns without re-summarizing. Keep checkpoint
  handoffs reusable across successive switches within the same frozen budget,
  without carrying suffix evidence again after exact composed compaction. Pin
  accepted handoff identity and the native root; summarize inherited prefixes
  before retaining current context and keep inherited coverage through later
  compactions without a projection. Reject malformed projection identities
  before admission and uncoordinated terminal recovery before journal repair.
  Let detached route resolvers select their own native roots. Existing
  configured hosts remain unchanged unless opted in.

- Add claim-only provider preparation leases that retain one conversation owner
  through native switch storage and transfer it once to ready turn admission.
  Keep preparation owned when reconciliation is unavailable, allowing validation
  failures to be corrected before incoming admission. Existing configured
  execution remains unchanged.

- Add opt-in native dispatch preparation with resolved tool declarations and
  single-use resource leases, without changing existing session paths. Keep
  preparation inert and direct/routed preparation reusable after invalid
  binding; normalize routed authentication failures and settle cleanup after
  rejection. Prepared dispatches remain valid while their abort signal and owner
  remain valid, requiring explicit unused-lease cleanup. Use ordinary provider
  authentication on each actual call, including OAuth refresh and credential
  persistence through the original shared store; do not pin accounts or record
  account provenance. Refuse non-persisting refresh, preserve late-bound
  OpenCode session attribution, reserve start time before admission and honor
  routed start allowances and post-admission reserves. Keep evidence filesystem
  failures generic and materialized chain capture bounded. Default runs are
  unchanged.

- Add reusable claim-and-permit-held host preparation, pinned no-tools
  producers, complete read-only chain capture and persisted
  frozen-budget/artifact access. Keep preparation inert and existing
  configurations unchanged unless opted in.

- Prepare bounded, ownership-checked model-switch payloads, immutable handoff
  artifacts and durable summary-attempt admission without migrating managed
  histories during preparation.

- Account model-switch storage and durable capacity plans in managed-history
  quotas under real conversation ownership. Protect pending switch evidence from
  ordinary mutation/retention and report long conversation IDs as unsupported
  switch storage without changing existing cold replay behavior. Validate
  storage owners and pending checks transactionally; preserve switching owners
  during logical reset and inactive fence cleanup. Avoid charging published
  state, fence bytes or accepted artifact capacity twice, reconcile provisional
  reservations, and report physical history bytes separately. Retain Windows
  mode exemptions. Forward guarded retirement authority through chained
  runtimes, fail closed when pinned switch storage disappears, and reclaim
  superseded states after durable replacement. Reuse canonical snapshots and
  durable cold reservations on retry; protect unreadable and same-owner
  retention victims and replan after unlocked native I/O. Charge only enrolled
  journals, preserve switched-away references and unknown header copies, verify
  torn bytes under writer ownership, and normalize runtime/bridge session roots.

- Add durable prepared model-switch producer orchestration with explicit-message
  billing generations, pending-message accounting and ready-only incoming
  admission under the Web-only opt-in. Preflight inherited-prefix compaction and
  capacity before intent publication. Preserve ordinary cancellation continuity
  after preparation selects fallback; skip unavailable outgoing producers
  without billing and distinguish native capture capacity and retryable root
  contention from generic failures. Recover after canonical publication and
  retain committed results across producer cleanup failures; refuse
  later-message budget overflow before further summary billing. Preserve
  consumed-message guards while abandoned switch billing states remain retained;
  later completed switches collect them, and consumed redeliveries are rejected
  before advancing another message's billing state.

- Store opt-in Web model-switch conversations in a single-journal format: one
  current native journal, one durable handoff and the latest switch receipt,
  with no epoch chain. Create the target journal, publish the binding, handoff
  and receipt, then retire the outgoing journal; consecutive same-model turns
  keep the current journal and forget only the advisory warm mapping until owned
  admission. Every model change, including returns, capacity and lost-journal
  cases, needs a structured handoff: outgoing summary, then the previously
  validated summary plus later history, then incoming summary. Later history
  alone is not a handoff, and native session state is never reused across
  models. Stream switch evidence from the journal, retaining work since the last
  compaction checkpoint and genuinely unresolved work; journal size alone does
  not refuse a switch, and outcome-unknown tool calls always stay in the ledger.
  Let an explicit source-model Web message cancel a pending switch storage-only,
  without a summary call; retrying a pending switch with new messages has no
  lifetime message-count limit. Refuse a third model as `handoff_pending`.
  Recover deleted, moved or partially restored current journals through the
  durable cold path, answer once from conversation history, warn
  `degraded_native_context` once and continue warm. Losing the whole session
  folder recovers on the next message; switches with lost journals use the usual
  summary handoff. Preserve unreadable journals and refuse them as
  `native_journal_unreadable`, never as missing. Read pending switches
  containing earlier source account metadata.

- Add OFF-default Web-only durable model switching through
  `runtime.session.modelSwitch.enabled`, requiring explicit continuous sessions
  and durable session storage. Persisted Web message IDs bound summary billing;
  pending messages never replay, and wrappers preserve identities across
  redelivery and forward owned preparation. Guarded model changes without
  persisted identities fail closed, and delivery identities require the Web
  source. Every durable-history user upgrades one way: the first durable turn
  rewrites canonical history as v3, with or without native Pi storage or
  switching. Stop all writers and back up canonical history and any native root
  first; rollback requires restoring the consistent backup. Keep no-ID turns on
  never-upgraded conversations on the original cold-replay path. Native no-ID
  wakes inherit the current durable model, not a different base or sticky
  selection, including declared no-ID requests and wakes after refused switches;
  drop sticky effort and context overrides, retaining the thread's 1M choice
  only where the current model supports it. Existing native conversations retain
  their durable model after `runtime.model` changes until a persisted Web
  message selects the new model. Keep saved Web wake routes when switching is
  off or history is ordinary. Persisted-ID Web turns from the first message and
  no-ID native wakes stay primary-only: a failure waits for the next message
  rather than starting a backup. Non-Web and no-ID turns without native state
  keep fallbacks; ordinary billing caps and recovery are unchanged. Same-model
  wakes use the current journal without switch billing; refuse unsupported
  native dispatch fallbacks. Cancel conversation-gate waiters without root-wide
  blocking or nested self-waits; detached same-conversation work may receive
  retryable `native_switch_busy`. Bootstrap recovers torn root-marker proposals
  and unreadable sibling history, settles interrupted not-yet-imported legacy Pi
  turns, and reports another owner's damaged recovery data as non-retryable
  `native_switch_damaged` without a drain. Report unreadable pending journals
  and completed handoffs clearly; preserve detached-load cancellation and
  distinguish own-journal damage from absence without scanning unrelated
  journals. Show plain-language `degraded_native_context` warnings in Web
  activity only on the recovering turn. Include an operator guide with
  enablement, restore-backup rollback, A1–A4 observable acceptance evidence,
  warning/refusal semantics and limits. Preserve native evidence during
  manual-compaction stale-map cleanup; only owned current-epoch, reset or
  retention operations physically delete it. IDs over 512 characters bypass
  switch preparation, including with the option OFF, without changing the native
  host-contract rejection.

- Reclaim history claims and active markers when their recorded process
  stable v2 incarnation no longer owns a reused PID. Use boot UUIDs and UTC
  process starts on macOS, and boot UUIDs/start ticks on Linux; bound macOS
  probes to five seconds. Keep v1, unknown, unavailable and other-platform
  identity PID-only. Cache per owner/wait and preserve live ownership; torn
  markers remain PID-only.
  Stop every older writer before upgrading; legacy coordination files remain
  readable, but pre-upgrade binaries cannot parse the new marker contents.

- Refuse explicit reset of damaged canonical, coordination, pending recovery,
  native-journal or billing evidence with non-retryable, file-naming repair
  guidance. Ignore recovery generations removed during unlocked preflight, and
  preserve damaged rollover members identified by their healthy logical fences.
  Preserve the evidence and keep damaged billing redelivery blocked
  before paid work. Document stopped-writer repair and its double-billing risk;
  reset does not attempt online repair or reconstruct lost native enrollment.

- Fix admitted cancellation accounting when a history coordinator aborts
  synchronously, while leaving custom-store cancellations before provider start
  without an account. Release exclusive history ownership when posted-reply
  delivery loading fails, preserving the original failure.

- Fix cancellation of contended history admission, exclusive turns and manual
  compaction without admitting the waiting input or calling a provider. Include
  binding/attachment preflight cancellation and app history wrappers; preserve
  cancellation accounts for already-admitted turns. Preserve predecessor
  ordering, release raced ownership and keep started publication, reset and
  drain cleanup non-cancellable. Give incomplete writes stable retryable busy
  errors and preserve permission-denied temp cleanup errors.

- Fix isolation of damaged conversation locks, active markers and dirty fences,
  keeping them charged and protected without refusing unrelated conversations. Stop creating redundant conversation-shard locks
  while preserving older writers' files. Reclaim owned torn markers and fence
  temps after writer death, preserve operational filesystem errors, and name
  damaged quota blockers. Document stopped-writer recovery for shared
  coordination.

- Fix duplicate file-operation lists when reusing a split-turn compaction
  summary.

- Fix empty Pi request-retry budgets to retain the default retries.

- Fix `piMaxRetries: 0` to disable both automatic request-retry layers, while
  preserving the default request retry budget.

- Fix loss of the previous compaction summary when splitting the first retained
  turn.

- Fix one stray file (for example `.DS_Store`) or one damaged file in the Pi
  session folder breaking every conversation. Unrelated entries are ignored and
  never deleted; a damaged file of unknown ownership blocks only a conversation
  whose own session file is missing, with `native_journal_unreadable`.

- Fix one stray or damaged file in the conversation history or legacy session
  folder stopping every conversation. Ignore unrelated names and preserve
  damaged entries (empty, malformed, wrong permissions or hard-linked), charging
  them against storage limits and refusing only their own conversation.
  Cancelling a native turn also stops its wait for a session lock held by
  another process. Set aside truncated conversation history unchanged as
  `<file>.damaged-<n>` instead of overwriting it, with a
  `conversation_history_set_aside` warning.

- Fix Pi dispatch evidence to stay monotonic for tool admission and live input,
  including prepared turns, early failures and thrown cleanup errors. Stop
  ordinary retries and backups once Pi yields a live input, even if it is later
  removed unconsumed; only never-yielded input transfers. Count a tool reaching
  admission conservatively even when a hook blocks its execution.

- Fix loss of earlier conversation and bounded tool history in ordinary
  warm-turn retries and backups. Stop failover with
  `detached_context_unavailable` if canonical history cannot be loaded, and keep
  detached identities private even when side effects settle during detachment.
  Configuring a fallback consents to history sharing; prepared native dispatch
  stays primary-only. Do not announce failover when cancellation settles during
  detached history loading.

- Fix managed runtime reuse for flat npm installs with shared hoisted
  dependencies, so subsequent starts use the warm verification path.

- Fix newly initialized BuJo memory to start without a manual rebuild by
  publishing its replay authority before the managed index. Keep incomplete
  initialization and missing historical authority fail-closed.

- Fix slow exact managed-runtime preparation with bounded filesystem work
  and invocation-local source verification reuse. Show preparation progress
  in `mono-agent start` and `mono-agent web start`, wait up to 30 minutes for
  a proven live installer without interrupting it, and safely reclaim up to
  two abandoned staging trees per preparation. Keep ownership handoffs waiting,
  preserve changed cleanup containers across retries, and throttle long waits.

- Fix fallback retries and backup models to run under a fresh provider
  attribution id instead of the primary's session (including the OpenCode
  `x-opencode-session` header), and withhold the provider session id and
  recovery receipt from every retry or backup result, not only successes.

- Fix fallback routing to never re-run tools: after an attempt started a tool
  or consumed a live input, no same-model retry or backup runs. The run ends
  with that failure and a `provider_failover_blocked` runtime warning naming
  the reason.

- Fix empty Pi replies after tool use with one same-session, tools-disabled
  finalization request; keep reasoning private and presentation attachments
  additive to normal reply text.

- Fix the `sharp` dependency vulnerability across the agent runtime,
  documentation and marketing sites.

- Fix the MCP SDK OAuth credential vulnerability across the workspace
  and the web console.

- Fix dependency vulnerabilities in `compression`, `proxy-addr` and
  `source-map-js` across the web console, documentation and marketing sites.

- Fix `WebFetch` to reject access challenges and empty URL/title-only evidence
  across extraction backends, and let automatic rendering recover total HTML
  parser failures without bypassing rate limits or access controls.

- Keep answer text before reply-presentation tools in the final reply across
  channels, without repeating it in the web console’s settled Activity.

- Fix provider readiness probes accepting premature or context-limited output
  as successful.

- Add independent default-off BuJo intention capture, conservative automatic
  expiry and bounded deliberate recency flags. Keep supported state changes as
  superseded history; exclude all dated and completed/abandoned notes from
  automatic context after reviewed enablement, without a schema migration.
  Validate intention-policy boundaries, preserve supported ends when omitted,
  keep deliberate fact sheets current and deny recency to invalid recording
  instants.

- Add explicit BuJo `memory curate prepare --semantic-review` for reviewed
  legacy note/event and label retyping with backup/restore, without invented
  attribution or dates.

- Add an opt-in private BuJo evaluation mode with external owner-only inputs and
  disposable replay stores, blinded label-only review, aggregate paired
  confidence intervals and code-only failures. Keep fictional benchmarks
  unchanged and refuse private evaluation in CI. Refuse SDK logging controls,
  embedding redirects and replaced/untrusted ancestors, including ACL grants or
  unknown ACL metadata across the full canonical ancestry; retain harmless
  verified deny-only ACLs on higher ancestors and report daily yields as point
  estimates without confidence intervals. Use an explicitly selected Pi auth
  store and owner-private workspace for private judges; check hosted credential
  availability before snapshot indexing and report distinct code-only setup,
  auth, runtime and output errors. Bound judging with concurrent, deduplicated
  calls, transient-only retries and numeric progress. Refuse unsafe Pi auth
  files and writable/foreign auth parents, preserving budget-exhaustion codes
  when recall wrappers swallow reservation failures. Bound retrieval replay with
  conservative UTC-day snapshots and volatile shared embedding results; meter
  only real embedding calls, count cache hits separately and expose content-free
  private progress with a specific budget-exhaustion code. Preserve cold replay
  service state across rebuilds and leave present diagnostics/capture chronology
  intact.

- Fix stale graph-expanded recall after memory writes, including when a
  pre-write search finishes afterward, without discarding pending invocation
  receipts.

- Add default-off BuJo `memory.profile.enabled` for an embedding-independent,
  600-code-point owner profile. Suppress unchanged automatic context on retained
  sessions using invocation receipts across isolated triggers, continuations and
  Remember writes; honor instant-aware profile expiry. Add the read-only
  `memory profile show` inspection view. Finish shutdown even when a
  recall-context reset hook fails.

- Keep memory recall and consolidation failure warnings content-free with
  stable codes instead of exception text, including when memory opt-ins are off.

- Add opt-in BuJo `tools.conversationSearch.datedSnippets` for owner-web
  `SearchConversations` message-date and role filters, bounded dated evidence
  and console links. Keep legacy search, the console UI and Telegram unchanged.
  Return stable search codes for malformed rich MCP arguments without validation
  diagnostics, including unavailable Telegram and flag-off requests, while
  preserving legacy SDK validation responses when rich search is unavailable.

- Fix sandbox-off and omitted-policy subprocesses to run directly on the host
  when no ProcessJobs roots require protection; report retained-root protection
  truthfully and distinguish confirmed sandbox denials from ordinary permission
  or command failures.

- Fix process-job store reopening after an owner crash during an atomic write,
  preserving committed records and removing verified replacement residue.

- Fix devalue serialization vulnerabilities in documentation and marketing site
  dependencies.

- Fix Telegram native rich-message input, including forwarded and replied-to
  structured text, tables, lists, captions, and bounded background context.

- Add opt-in `tools.computerUse` desktop control through separately installed
  `cua-driver`, with executable discovery, doctor readiness, and safety guidance.
  Keep startup available with a warning when the optional driver is missing.
  Keep permission modes operator-owned; external MCP tools bypass built-in policy.

- Add an optional compact-first setting to web scheduled wake-ups, in the editor
  and console tools; keep wake turns running even when compaction cannot finish.

- Fix the web model picker to fit the available screen space, with denser
  provider and thinking controls and always-visible context and close actions.

- Keep Anthropic requests working with strict tool schemas using keywords such
  as `minimum`/`maximum`, and make providers back off rather than retry
  immediately on an unparseable `Retry-After` date. Report Anthropic workload
  identity federation settings as ambient evidence, not a verified credential.

- Let authenticated console restarts validate and apply edited startup inputs
  on supervised workers, keeping the old worker online on invalid inputs or
  approval failures; require terminal restart for unavailable runtime packages.

- Add web-console `SuggestReplies` quick-action buttons beneath final replies,
  including web-bound job wakes; clicks send a normal follow-up user message,
  and old choices become inert after a later user turn.

- Fix interrupted process-job wakes proven never admitted to retry once after
  restart, while keeping possibly admitted and legacy wakes replay-suppressed.
  Keep child questions waiting for the parent visible in the console job shelf.
  Upgrade the web console first or with agents; older strict consoles reject new
  agent wakes as visible terminal failures without stripped-payload retries.

- Keep pinned, conversation-owning, and mid-restart agents in the web console
  as offline without switching the selected agent or conversation during a stop
  or restart.

- Fix orphaned background subagent reservations blocking new `Agent` calls after
  restart; retire failed first admissions and require close/recreate when session
  continuity cannot be proven.

- Let eligible GPT models opt into a 1,000,000-token context window through
  model declarations and the web console’s **Context window** chips. Keep it off
  by default, persist conversation and new-conversation choices, and retain
  configured compaction corrections, learned overflow limits, and pricing tiers.
  Clear stale client selections when eligibility changes and display each model’s
  own configured context policy.

- Fix background `Agent` and `AgentManage` admission after live completion
  steering, and release proven never-admitted reservations without masking the
  allowlisted start failure.

## 0.25.1 — Busy-aware worker maintenance restarts (2026-09-30)

- Keep unattended macOS worker maintenance from interrupting active turns,
  admitted process jobs and completion wakes, or pending `AskUser` until idle
  or a bounded ceiling; report deferrals and forced stops in `doctor` and
  `status`, and fix shutdown diagnostics to name the received signal.

## 0.25.0 — Telegram topics, web wake-ups and language-neutral memory (2026-09-30)

- Show the web console's provider usage refresh result as a short muted line
  under the Providers actions ("Updated 9:06 AM", full timestamp on hover), and
  report a failed refresh once per provider at note size.

- Fix PeerAgent, ACP bridge, and web console operator key selection to prefer
  each agent's own key over the caller's ambient key; report allowlisted peer
  bridge startup causes without exposing raw diagnostics.

- Keep web live-input delivery open while a blocking agent operation delays its
  response, then bound missing receipts after the turn settles. Apply pending or
  uncertain steers inline when their exact receipt arrives without resending.

- Add ChatGPT sign-in and API-key method choice for the `openai` provider in
  CLI, guided setup and Agent settings, with a stable installation identity,
  owner-only credential persistence and remote-browser paste-back. Keep
  `openai-codex` and default model routes unchanged.

- Let conversation-limited background subagents and commands wait in a bounded
  queue for a running slot; show queue receipts and capacity, and release
  never-started subagent reservations without a recovery demand.

- Update `undici` to 8.11.2 in `agent-app`, `operator-adapter` and `web` for
  the GHSA-rfgv-xxqx-mfg5 and GHSA-w293-vg96-wgc3 advisories.

- Add a single durable web-conversation notice when a dispatched parent turn
  loses its agent process, without replaying the turn or claiming child outcomes.
  An attempted wake may remain ambiguous; explicitly cancelled turns are excluded.

- Let supervised restarts briefly drain running background jobs before cancelling
  unsettled work, inside the existing ten-second shutdown deadline.

- Flag duplicate object keys anywhere in `mono-agent.config.json` as errors in
  `validate` and `doctor`; runtime loading warns and keeps the last value.

- Keep a supervised agent running when console restart would relaunch it with
  unapproved launchd inputs or invalid systemd inputs; show durable launchd
  snapshot refusal in `mono-agent status` if inputs race after acceptance.

- Keep manual web compaction visible after a lost response with a durable
  outcome-unknown marker, wait up to 15 minutes, and cancel uncommitted agent
  compaction when its client disconnects.

- Let Pi 0.99.1 provide Claude Sonnet 5.5 natively and list GPT-6.1 Sol
  through existing chat discovery. Pi also retires catalog rows including
  `opencode-go:kimi-k2.6`, `glm-5.1`, `qwen3.6-plus` and `qwen3.7-max` on
  OpenCode-Go: replace removed `model` or fallback references when doctor
  reports them. `openai-codex` now displays as "OpenAI Codex (legacy)" under
  the same id; the new ChatGPT sign-in on `openai` is not offered yet.

- Add bounded read-only salvage to interrupted detached child wakes and authorized
  `AgentManage inspect`: distinguish placed tool results from unknown outcomes,
  without resuming the old instance or guaranteeing tool-effect completeness.

- Add `FinishSilently({})` for admitted host-raised process-job wakes and
  notify-enabled cron/webhook turns, recording silent completion without a
  model-written answer; keep `NOTHING_TO_REPORT` as a fallback.

- Keep every in-progress Background jobs shelf indicator static, using the same
  half-filled circle in the closed bar and open rows.

- Fix `MemoryRecall` guidance sections to show only query-ranked preferences and
  verified lessons, with a score floor unless the kind is requested explicitly;
  guide agents to search one topic per call and treat weak hits as context.

- Count every row of the web Background jobs shelf exactly once, so its numbers
  add up: a question, work in progress, an issue (a success whose wake failed
  included), a cancellation, or done. The closed bar and the open header show
  these as glyph-and-number chips without words; while two or more rows are
  current, the closed bar names them (agent id or command tool) with "+n" for
  those that do not fit. History shows a bare count, a short note replaces the
  bounded-history sentence, and the parent's calls in an agent group's timeline
  lose their constant background, keeping a tint only when hovered, focused or
  open.

- Add `memory.capture.webhook: false` to skip automatic BuJo capture on
  host-identified webhook turns, leaving other turns and explicit writes unchanged.
- Give cron and webhook turns with automatic capture off short host-owned,
  capability-matched Remember guidance when the write tool is enabled.

- Add `memory.capture.cron: false` to skip automatic BuJo capture for cron
  firings without changing other turns or explicit memory writes.
- Let BuJo `Remember` link an existing person, mark unlinked scan observations
  replaceable, and explicitly supersede captured notes/events or enhanced writes,
  preserving history while protecting plain text-only Remember lines.

- Add `anthropic:claude-sonnet-5-5` to model discovery, runtime routing,
  reasoning-effort selection, and pricing through Pi's native catalog, with
  a 1M context window and $2/$10 pricing.

- Fix background `PeerAgent` job cards and exact-origin completion wakes in the
  web console by keeping peer projections free of subagent-only telemetry.

- Keep Telegram's native `typing…` indicator alive throughout an active agent
  turn, including while its transient tool ledger is posted or edited, and stop
  it before the final answer or cancellation.

- Post the next Telegram `AskUser` question below a person's custom **Other**
  reply instead of editing the earlier question above that reply.

- Send Telegram final answers as native Rich Markdown so GFM tables and ordinary
  formatting render together; custom clients without rich-message support retain
  a safe MarkdownV2 fallback with aligned code-block tables.

- Group the web Background jobs shelf by detached child: every `Agent` and
  `AgentManage` turn of one subagent instance, or every `PeerAgent` job to one
  peer, is one row showing the child's id and newest task. Opening it shows a
  timeline of the parent's calls as tool rows (brief, messages and replies,
  foreground messages, steer, stop, close, peer answers), each opening to its
  whole text, between the child's turns. The shelf counts these rows, and only
  a group's newest turn can make it an issue. The closed bar drops its visible
  "Background jobs" title; its chips carry their words when nothing is running.

- Polish the web wake-up schedule editor on phones: a clearly tinted Once/Weekly
  selection, date and time values centred in their fields, and date and time
  values shown at the sheet's own text size on touch screens while the native
  picker keeps the 16px size that stops iOS from zooming. Summary and header
  text now match the other settings sheets.

- Add opt-in `telegram.projects.enabled` to make each Telegram forum topic the
  bot sees (and a forum's General conversation) an ordinary web-console
  project named `Chat › Topic`. The project's shared context reaches every
  turn in that topic; when the web console is unreachable the turn uses the
  last known context and logs it. On a message a person sends, the agent can
  use the console project tools (not tags, read state or wake-ups) to edit
  context or make the current topic a project, and `TelegramSendMessage` /
  `TelegramSendFile` accept `projectId` so topic ids stay hidden. Sync is one
  way: renames update auto-named projects, closed topics are shown, a send
  that finds the topic deleted marks it gone, and deleting a project detaches
  the topic without touching Telegram. Existing configs are unchanged.

- Use the same circular glyphs in the web Background jobs shelf's closed-bar
  chips as in its rows: issues show a red cross and finished jobs a green
  check, replacing the warning triangle and history arrow.

- Show agent settings as one scrolling page with a persistent agent header,
  immediately available Pin control, and inline new-conversation save actions.

- Fix web memory recall and capture using host-generated project, tag, or
  conversation-marker text instead of the bound, model-visible owner message,
  including attachment context and live follow-ups.

- Keep owner turns of at most 16 Unicode code points on web, TUI and ACP from
  injecting unsolicited relevant lines while retaining person cards, labelled
  background, explicit `MemoryRecall`, and capture.

- Give each Telegram forum topic its own conversation, history, queue,
  `/cancel`, `/new`, and `/model`/`/effort` selection, and send replies,
  activity, questions, status lines, files, and background-job cards back to
  the originating topic. The General topic, private chats, and non-forum groups
  keep their existing `telegram:<chat>` conversation. Automations can target a
  topic with `notifyConversationId: "telegram:<chat>:<topic>"`, send tools
  accept `message_thread_id` and stay in the current topic by default, the
  agent is told the topic's name, and the JSON-only `telegram.topics` list sets
  a per-topic `groupMode` without widening the chat allowlist.

- Add Telegram `groupMode: "listen"` (group-wide or per topic): the bot still
  answers only when mentioned or replied to, but its next answer sees the
  unaddressed messages since it last spoke as bounded background context.

- Let `memory.capture.focus` guide the review of extracted assistant memory
  lines as well as extraction, without changing unfocused capture or allowing
  review to drop owner-stated lines.

- Let the web console open agent settings in the conversation column on desktop
  and as a pushed list and detail on phones. Keep per-agent new-conversation
  drafts until Save or Discard, and group pinning, restart and agent details.

- Keep the web composer's input focused and its caret after inserting a skill
  from the browser, including on touch devices where focus must retain the
  software keyboard.

- Fix the unknown Context usage dash color and retain compaction outcomes as
  conversation markers for the transcript and the next turn. Keep automatic
  compaction dividers between the activities on either side of the event.

- Redesign the web wake-up schedule editor as a focus-contained sheet with a
  plain-language summary, the saved next wake-up in the schedule's timezone
  (plus your own when it differs), weekday chips, distinct time pills,
  iOS-safe date and time fields, a UTF-8 message counter, Load latest after a
  conflicting change and an inline delete confirmation. Fix next wake-up times
  that were labelled with the schedule's timezone but shown in the device's.

- Replace the web console's Background jobs dock with a compact shelf above the
  composer. Closed, it is one line with the single job's purpose or marked counts
  of active jobs, pending agent questions and issues; opened, it lists current
  work purpose-first with state, elapsed time, tool and an output or step
  preview, and keeps finished jobs behind History. Command and agent jobs get
  distinct glyphs, stopping and pending-question states are shown, cancelled
  jobs no longer read as failures, and nothing opens by itself.

- Give the web Background jobs shelf one set of circular status glyphs:
  outlined rings for current work (empty for queued, half-filled for in
  progress, a square for stopping, `?` for a question) and solid discs for
  outcomes (a check for done, a cross for failures, a clock for timeouts, a
  square for cancelled). In progress is yellow and done is green in every
  console theme. Only the closed bar's indicator spins, continuously while a
  job runs and never under reduced motion; open rows stay still, and the bar
  shows an agent or terminal icon beside a single job's purpose.

- Fix the web Context usage phone sheet's dark overlay and show manual and
  automatic compaction outcomes as visible conversation dividers. Keep a running
  manual compaction visible after closing the sheet, switching chats or reloading,
  and hold new messages until it finishes. Show the conversation-wide cache hit
  share alongside processed tokens in the Context usage dialog.

- Let agents configure reply-file storage up to an explicit unlimited setting,
  default to 2 GiB, and select a per-file limit up to the 20 MiB delivery cap.
  Group repeated storage-full reply failures into one card per reply.

- Let the web Context usage sheet show the window, conversation-wide tokens,
  estimated cost by model and subagent share, compact provider plan meters, and
  manual Compact. Older detached subagent jobs without token reports leave
  totals as lower bounds.

- Show measured synchronous subagent tokens in the web Context usage sub-line,
  distinguish mixed reports from missing reports, and accept detached job
  token counts across staged upgrades.

- Add per-job token counts to detached subagent progress when reported; show
  exact Context totals once every detached job has measured tokens.

- Fix manual context compaction for app-hosted conversations with durable Pi
  sessions, including web model selections; log safe unsupported reasons on the
  host while keeping operator responses generic.

- Keep host-owned process-job wakes out of automatic memory context while
  retaining explicit recall and capture attribution; show task lines as recorded
  history rather than open to-dos, and mark dated events ended when their
  structured event date or timestamp has passed in local-day/instant order.
  Explicit `MemoryRecall` reports the same ended status.

- Memory capture no longer writes open task lines. A line the extractor types
  as a task is stored as a dated history note without a host-derived fact; task
  lifecycle belongs to the agent's task tools.

- Add `mono-agent memory curate prepare --tasks-to-notes [--before <date>]
  [--capture-only]`: a reviewed, model-free plan that turns open task lines into
  dated history notes, keeping their id, text, date and labels. Apply and
  restore work like other curate plans.

- Let BuJo capture select an optional agent-host model for reconciliation only
  with `memory.capture.reconcileModel`; leave extraction, review and the unset
  default unchanged. Model failures retain capture retry behavior.

- Add a local web console Storybook documenting live theme tokens, component
  states and open context-usage/other overlays, with a CI static build; keep its
  dev dependencies and stories out of the published web package.

- Let agents read, set and clear wake-up schedules for their current web
  conversation; tool-set one-offs must be at least five minutes ahead. Fired
  turns arrive later in the same conversation.

- Fix `PeerAgent` stop to wait for an interrupted peer turn to finish writing
  thread state before reporting completion.

- Add one-off and weekly timezone-aware wake-up schedules to ordinary web
  conversations, with edit, pause, resume, delete, live list status and a distinct
  scheduled transcript item. Keep busy occurrences pending until an idle turn;
  skip unqueued occurrences more than 60 minutes late.

- Remove the BuJo English automatic-recall grammar and use bounded, score-based
  possibly-relevant context in standalone stores; Lite and degraded lexical
  recall remain available explicitly; `load()` returns no automatic block on an
  embedding outage rather than injecting lexical-only results.

- Memory capture adds one small review call after extraction on turns with
  assistant lines or the owner's own statements. It labels the owner's stated
  likes, dislikes and tastes (in any language) as preferences, beside the owner
  fact, and drops assistant lines that are general world information or
  transient process reports. It never rewrites a line or drops what the user,
  a tool or a document said; turns without such lines make no extra call.

- Let explicit `MemoryRecall` search in any language without English query
  suppression or prose-based conflict guesses. Keep automatic possibly-relevant
  selection language-neutral, and restrict owner backfill to existing structured
  owner labels instead of interpreting English prose.

- Fix `memory curate prepare` to refuse an existing private plan before model
  work and tell operators to choose a new path.
- Report safe curation failure reasons and whether `memory curate apply`
  restored the pre-apply store, including interrupted recovery.
- Let `memory labels --limit N` inspect up to 1000 indexed labels (default 200)
  and return a JSON usage error for unknown flags.
- Let `memory --help` and memory subcommand `--help` print relevant usage.

- Memory capture lets the user's own correction supersede an older line. When
  a user-sourced memory contradicts an existing one, including a recorded
  assistant inference or recommendation whose premise the user corrects,
  reconciliation now supersedes the old line instead of storing both. Merely
  related details stay separate. On a verified owner turn this also replaces
  the owner's own earlier preference line (never a peer's), which stays as
  superseded history.
  The capture near-duplicate guard no longer uses
  English reporting verbs or word-shape similarity: only identical wording is
  a duplicate, which stops distinct facts that share a long prefix from
  failing the whole capture.

- Memory capture drops the assistant's own low-salience lines. A memory the
  extraction model marks as `assistant`-sourced (or a `user` claim the host
  bounds to `assistant`) needs a model salience of at least 0.5; below that it
  is not stored, along with any entity or relation only it named. This keeps
  the assistant's progress and status reports and generic advice out of memory
  in any language, with no word lists. User, tool and document lines are
  unaffected.

- Memory capture no longer uses English grammar or word lists on the write
  side, so it works the same in any language. The extraction model now marks
  each memory's `source` (`user`, `assistant`, `tool` or `document`) in its
  existing call, and the host trusts it only within structural bounds: `user`
  on a human turn with user text, `tool` with host-observed tool outcomes.
  Owner facts need a `person:owner` association and a `user` source on a
  verified owner turn; other person facts need the entity association and the
  name in the line; a fact is user-stated when the user's text names the
  person (and contains a structured value). Preferences need a `user` source;
  verified lessons need the model's label and a successful tool outcome.
  Removed: owner-property, question, stop-word, preference-verb, lesson
  connective and month word lists in labels; first-person, doubt and age
  vocabularies in the capture safety filter (the extraction rubric covers
  them); age/"currently" and state-topic vocabularies in reconcile, which now
  offers a candidate's same-entity lines by graph association; question-word
  lists in recall name anchors, which now come from associated entity names;
  English title abbreviations in sentence splitting; and the ping/test skip
  list in the harness. Credential token formats and the credential-context
  deny list stay. Structured dates validate only in ISO or unambiguous numeric
  form; a structured owner property on a line that also involves another
  person stays a coarse owner fact; a dated UPDATE of an undated line becomes a
  dated supersession instead of an in-place rewrite.

- `mono-agent memory curate prepare --limit 0 --link-people` proposes reviewed
  person associations, without a model, for live note and event lines that
  contain a person entity's full proper display name, exactly as written.
  Matching uses only the graph's entity names, with no word lists or grammar
  rules; ambiguous names are never linked. Links are pre-accepted, reviewable as
  `associate:person-name`, bounded to 1024 per pass and idempotent; the next
  `--limit 0` pass derives coarse labels for them.

- Turn-start automatic memory now shows a small "possibly relevant" block for
  the main model to judge, instead of English question grammar deciding what
  counts as an answer. The block holds up to three lines chosen only by
  retrieval score (a floor and a window below the top line), so it works in any
  language. Current lines are preferred, lines are listed oldest first, and
  each line shows its recorded date, whether it is current, superseded or
  ended, and who said it when known. The automatic context stays under about
  2.5 KB. Lexical-only results and non-owner turns (group chats, other senders,
  triggers) get no automatic block. Person cards appear on an exact name or id
  match and no longer filter facts by English question words. The explicit
  `MemoryRecall` tool is unchanged. The memory behaviour scorecard now reports
  how often the answer is present and gates on lines shown for negative
  questions.

- `mono-agent status --config <path>` run from another directory now finds the
  running agent when its config keeps a folder-local trace registry. Status
  also checks the agent's global registry mirror instead of only the registry
  path resolved against the current directory.

- `mono-agent memory curate` no longer produces a plan that both drops a line
  and links it to the owner. `prepare --owner-backfill` leaves out lines the
  plan proposes to drop, and `review` sets the owner link to not accepted when
  the line's drop is accepted, reporting the count. Such plans used to fail at
  `apply` with "conflicting owner association".

- Derive coarse `label:v1` person facts from associated durable capture lines
  without a model label proposal, and let `memory curate prepare --limit 0`
  propose the same labels for existing lines without model calls. Keep
  structured direct answers bound to the selected source line, while any relevant
  labelled value that disagrees with the selected line still asks instead of
  answering; do not downgrade readers after writing coarse facts. The `--limit 0`
  pass is bounded (1024 labels and the plan size cap), idempotent, walks oldest
  or `--select recent` first, and turns a bad line into a discard; `--select`
  now reaches `curate prepare` from the CLI. Curate labels are always
  assistant-inferred and validated against every graph display name; rewrites
  keep supported labels, preferences and lessons unchanged and turn legacy
  relationship facts into coarse ones. Legacy relationship roles are read as
  plain tokens. Re-prepare curate plans created by an older version.

- Keep capture and curate labels for supported natural-phrasing person facts and
  user-stated standing instructions, including negative preferences. Keep
  assistant-only claims inferred (a coarse fact is user-stated only when a
  user sentence that is not a question asserts its claim) and reject unsupported retrospective labels.
  Verified lessons no longer require a failed retry.

- Embed large explicit memory plans (curate, forget) in bounded provider
  batches. Applying a plan with hundreds of dropped lines no longer sends one
  oversized request that a local Ollama runner rejects.

- Keep completed-turn capture focused on durable claims, dated changes, and
  evidenced outcomes through model guidance. Owner preferences are not rejected
  merely because their wording resembles an instruction.

- Select memory curation candidates from bounded recent, repeated, risky, and
  oldest shares by default. `--select oldest` retains oldest-first selection;
  dry-run and prepare report bucket counts without exposing memory text.

- `MemoryRecall` returns fewer weak hits on the local hybrid store. It drops
  hits more than `0.15` below the best one and, when the best hit clears the
  `0.65` floor, hits below the floor; the best hit is always kept. Hits carry
  `currentness` (`current`/`superseded`), and the result says
  `Insufficient evidence` or `Conflicting values` (structured `evidence`) when
  the best hit is weak or the top candidates disagree. The new fields are
  optional; remote and degraded results are unchanged.

- `mono-agent memory curate prepare --owner-backfill` proposes `person:owner`
  associations for older live lines where the owner is the subject: the text
  starts with "The user" plus a verb or "The user's" plus an owner property
  (name, birthday, home, work), or the labels already attribute the line to the
  owner. No model is called. Proposals are reviewed as `associate:owner`; bare
  "User ..." lines are `associate:owner-bare` and must be accepted explicitly.
  Apply uses the usual curate backup and restore.

- Keep captured relationship labels aligned with their schema role words, while
  binding owner facts only to directly supported owner properties.

- Memory recall scores are clamped to `[0, 1]`; salience and insight
  tie-breakers can no longer push a score above a perfect match.

- Preference and lesson background is injected only when its memory ranks in
  the top eight hits and leads the median candidate score by `0.1`, instead of
  whenever it clears the absolute `0.35` floor.

- Person cards show a young age in months, weeks or days instead of
  `age 0`.

- Automatic recall can inject ordinary single-clause memory lines, not only
  canonical `X's Y is Z` facts. The line must cover every content word of the
  question and lead the next unrelated hit by a clear score margin. First-person
  questions on owner turns read as the owner.

- Write only the touched memories and entities to the BuJo graph index after each
  capture, Remember or migrate decision once startup repair has proven the base,
  instead of replacing the whole projection; the canonical graph is still read in
  full, and recovery and rebuild keep full parity checks. Per-turn capture on a
  large store drops from seconds to well under two seconds of host CPU.

- Add `mono-agent memory entities --duplicates` to list entity names held by
  several ids, with types and association counts. `memory curate prepare|review`
  now accept operator merges (`--merge <fromId>=<toId>`, `--merge-file`,
  `--allow-cross-type`). These may join different names, and different types
  when allowed. They run through the same reviewed apply, backup and restore as
  other curation. `curate prepare --limit 0` prepares merges without a model call.
  Merges that would leave an invalid fact label (a relationship to itself, or a
  person label on a non-person id) are refused before backup; labels that
  become identical collapse to one. Capture binds `person:owner` only on
  host-verified owner turns.

- On the operator's own turns, automatic recall reads a first-person question
  that names nobody else (`When was I born?`) as a question about the canonical
  owner id `person:owner` and answers from its labelled facts.

- Memory capture tells the model which id to reuse when several known entities
  share one name: the most-associated id is marked preferred and the others
  point at it. Equally matching hints now rank the most-used entity first, so an
  established person is not crowded out by newer one-off tasks that share a
  word. Owner turns offer the canonical `person:owner` id first.

- Keep completed-turn capture moving when candidates share a reconciliation
  target, and offer same-entity state lines for supersession even when their
  wording differs. Retain supported kinship and owner fact labels; omit
  first-person, speculative, age-only, and credential-bearing capture lines.

- Keep `memory curate prepare` limited to rebuild-indexed lines and report
  skipped canonical-line counts by reason. Refuse unindexed selections before
  backup and show safe failure reasons after recovered apply errors.

- Memory recall gives a name match a smaller bonus (`0.08`) than an exact
  number or date (`0.15`), so records that only share a person's name no longer
  outscore true answers to other questions.

- Automatic memory recall injects only the labelled person facts a question asks
  about, instead of the whole person card for every name mention. On the
  operator's own turns they answer directly when the question names the whole
  key and no other value or recalled record disagrees; elsewhere they stay
  background. Fact keys drop the `other:` prefix and values render as text, not
  JSON, in automatic recall and the `MemoryRecall` fact sheet.

- Automatic memory recall reads lower-case and `what's` questions, and on the
  operator's own web/TUI/ACP turns it answers first-person questions (`What is
  my phone number?`) from owner facts and `The user reports that …` records.
  Multi-clause and hedged records still abstain.
- Keep extracted BuJo memories across reconciliation retries and retain novel
  facts if the classifier still fails on the last attempt; give structured
  memory calls time to finish.
- Label directly supported owner facts and senderless owner preferences, preserve
  dated updates as history, and split multi-sentence captures before the
  160-code-point bound. Keep old preference and lesson lines when a replacement
  cannot safely carry their labels.

- Add `memory.embeddings.instructions` so each embedding model gets the
  query/document prefixes it was trained for (`bge-m3` none, Snowflake Arctic
  Embed 2 `query: `, Qwen3 its instruction; nomic and other models keep
  `search_query:`/`search_document:`). The default `auto` never forces a
  rebuild: an existing index keeps its prefixes until the next stopped-agent
  `mono-agent memory rebuild`, which adopts the model preset.

- Rank memory recall by embedding similarity. Shared generic words no longer
  push a record to the top; only exact names, numbers and dates add a small,
  accent-insensitive boost. Explicit `MemoryRecall` keeps the backend order,
  and lexical-only recall is unchanged.

- Add reviewed `memory curate` plans for one-time BuJo cleanup, including bounded
  model proposals, category acceptance, stopped-store backup and restore. No
  proposals are applied automatically; unsupported legacy authority is rejected.
- Let `memory curate` process up to 8192 lines in a 16 MiB private plan and
  apply accepted lines despite unrelated live captures. Report safe preparation
  and review errors; changed selected lines still refuse apply before backup.

- Let `memory curate prepare` use tool-less structured model calls without
  blocking a running agent's root lease, close provider sessions after calls,
  retry failed batches once, and report bounded discard reason categories.
  Curation now favors durable dated facts over transient process chatter.

- Add labelled fact sheets and scoped guidance to explicit `MemoryRecall`, plus
  read-only `memory labels` and `memory lessons --propose` operator views. Remote
  recall backends and ordinary dated hits remain unchanged.

- Add bounded, scoped working preferences and lessons plus sourced person cards
  to automatic BuJo recall. Conflicting facts prompt a question; direct-fact
  selection and remote memory stores retain their existing behavior.

- Stop a Pi-native turn that is aborted while proactive or mid-run compaction is
  being prepared. It now returns cancelled before the provider request instead of
  running the model and tools and rolling the turn back afterwards.

- Let foreground child `Bash` and `Exec` exceed 120 seconds, bounded by
  `subagents.commandTimeoutMs` and remaining child turn time with a settlement
  reserve. Interactive parent turns retain the 120-second cap.

- Let `Agent` and read-only calls overlap when exclusive tools are merely offered.
  Invoked stateful, MCP, and unknown tools remain exclusive FIFO barriers;
  `piToolExecutionMode: "sequential"` still serializes every call.

- Let BuJo capture narrow automatic memories with bounded operator guidance and
  an optional host-validated fact/preference/lesson kind filter. Unset keeps the
  existing capture behavior; explicit `Remember` writes are unaffected.

- Let BuJo capture attach host-checked fact, preference, and verified lesson labels
  in its existing extraction call. Drop unsupported labels without losing a memory;
  keep tool outcomes category-only and leave automatic recall unchanged.

- Fix the web console's Compact button for configured agents and explain when a
  selected model cannot compact the conversation's existing session.
- Add validated fact, preference, and lesson labels to BuJo daily bullets with
  rebuildable SQLite lookups. Older readers treat them as ordinary refs; memory
  automatic recall does not yet use labels. Changed-text updates and supersedes
  need explicit replacement labels; malformed source labels
  leave their bullets readable and appear with locations in audit.

- Add optional, host-verified speaker provenance to completed-turn memory
  admission. Keep legacy retries byte-compatible and treat absent or direct
  programmatic origins as unknown; this does not yet emit typed graph facts.
- Let `Bash` and `Exec` use a `workdir` under the configured
  `tools.filesystem` roots when the sandbox is off, matching the file tools.
  Workdirs outside every allowed root, or symlinks escaping one, stay denied.

- Keep installed full-screen iPad console header content and error notices below
  iPadOS 27's hard top-edge blur. iPhone and inset-zero windows retain their layout.
- Keep scheduled and webhook memory capture honestly labelled, preserve user-origin
  facts when assistant replies repeat them, and avoid dating new age snapshots as
  revisions to old daily entries.
- Rank explicit `MemoryRecall` results by query coverage without changing automatic
  recall thresholds, and show each result's recorded and validity timestamps.

- Let native `subagents.timeoutMs` and profile timeouts reach four hours; reserve
  settlement time inside detached job deadlines. Resume the same persistent
  transcript with an ordinary `AgentManage` message after a certified settled
  child timeout, without ack. Uncertain ownership or continuity stays fenced;
  coordinate host and console upgrades for the optional strict recovery marker.

- Let operators restart one supervised, keyed agent from its web-console settings
  or a `ProposeRestart` reply card. Show interruption confirmation and durable
  progress, then report success only for a new ready process; refusals and
  unconfirmed requests stay distinct. Other channels do not receive the tool.
- Add config-declared local `PeerAgent` calls with named ACP threads, foreground
  replies, and optional durable background wakes on wake-capable turns. Reject
  replayed handoffs and peer cycles; recover lost or exhausted sessions only
  on a new explicit send, without imposing a sandbox on any turn.
- Relay a peer's AskUser forms to the calling `PeerAgent` agent, which answers
  or declines them with bounded `answer`/`decline` actions and exact-origin
  question and continuation wakes, never replayed on restart. Show peer
  questions as readable fields and choices in Slack, Telegram and web job
  cards, edit those cards in place when a question is answered, expires or is
  interrupted, and cancel turns whose question can no longer be delivered.

## 0.24.0 — JSON-only core configuration (2026-09-23)

- **Breaking: remove core environment configuration overrides.** Resolve core
  settings only from `mono-agent.config.json`, then built-in defaults, and
  silently ignore stale `MONO_AGENT_*` core variables. Environment values remain
  available for adapter settings, secret references, and process plumbing.

- **Breaking: `@mono-agent/config` drops its environment-layer exports.**
  `loadMonoAgentConfigWithSources` and `CONFIG_ENV_KEYS` are removed. Load
  config with `loadMonoAgentConfig` or `resolveJsonMonoAgentConfig`; the
  core field-id registry is now `CORE_CONFIG_FIELD_IDS`.

- Include every 0.23.1 change listed below. The 0.23.1 packages were uploaded
  to npm but never became `latest`, so upgrade from 0.23.0 directly to 0.24.0.

## 0.23.1 — Pi 0.87.1 models and console fixes (2026-09-23)

- Show commands first in background agent job progress and inline subagent
  activity: the working directory appears once in the job metadata line instead
  of a `cd` prefix, and expanded job calls wrap rather than hiding their
  trailing arguments.

- Fix the Compact button not appearing for agents in the web console when
  manual compaction is available.

- Let `Bash` and `Exec` run in policy-allowed workdirs outside the session
  workspace, including background jobs; reject denied or missing directories
  instead of silently switching to the workspace.

- Log an undelivered process-job card update once, with its reason. Agents
  previously wrote a second warning reading only "unknown lifecycle-surface
  failure" for every such failure. An update skipped while the web console
  restarts is now logged at info rather than as a warning, because the console
  re-reads running job cards when it reconnects.

- Fix installed iOS 27 consoles showing system blur over the top of the screen;
  the status-bar band now takes the header colour without changing layout.

- Add a Compact action to the web console's context-usage popup for capable
  agents. It summarizes the selected conversation on demand without sending a
  new chat turn, reports token estimates or errors, and leaves automatic
  compaction thresholds unchanged.

- Let Pi 0.87.1 provide Claude Opus 5.5 and GPT-6 Sol/Luna directly in model
  discovery, runtime routing and pricing (Sol/Luna on both OpenAI and Codex).
  Sol/Luna now have Pi's 272,000-token context window instead of the temporary
  1,050,000-token backfill, so compaction uses the smaller limit. Anthropic
  OAuth now uses Pi's Claude Code identity.

- Use Pi 0.87.1's lower GPT-5.6 Sol catalog rates: input/output $4/$20 per
  million tokens, down from $5/$30; requests above 272,000 input tokens use
  $8/$30 instead of $10/$45. Cache read/write rates also decrease.

## 0.23.0 — Framework simplification and AgentManage (2026-09-22)

- **Change a persistent subagent's model or effort on its next turn.**
  `AgentManage({id, message, model, effort})` runs the continuation on the new
  route while the child keeps its durable session and full prior context, and
  persists that route on the instance so later continuations inherit it without
  repeating it. `model` offers the same configured choices as `Agent` and only
  appears when the host configured any; `effort` takes the usual levels. Both
  compose with `background: true`, `close: true` and `ack`, and are rejected —
  with no turn started and no registry write — for `stop`, `steer`, `inspect`
  and close-only calls, and for an unknown model name or effort level. The
  result reports `requested` and `executed` exactly as `Agent` does, and the new
  route badges the activity row from the moment the turn starts. A turn that
  fails keeps the new route, because the next continuation should inherit what
  was asked for; a failed foreground retarget still leaves the instance
  close-only until its recovery evidence is acknowledged, exactly as any other
  failed foreground turn does.

- Restyle the usage meters' on-track marker as a dot inside the bar in the
  meter's own accent palette, instead of a full-contrast hairline drawn across
  it. Once the fill passes the dot it flips to the surface colour, so it stays
  readable on both the filled and unfilled track in light and dark themes. Screenshot evidence now covers
  both themes. No projection, contract or accessible-name change.

- Fix `Reply` on a cron run importing only the first 2 KiB of a longer
  result. The reply context now carries the full stored result text, bounded
  only by the 32 KiB context-import limit, and later summary polls no longer
  downgrade already-stored fuller run text to the clipped prefix.

- **Steer a running detached subagent.** `AgentManage({id, steer: "<text>"})`
  offers text into a persistent child's in-progress detached turn, the way live
  input reaches a running conversation, and returns an honest receipt: `applied`
  when the child consumed it, `pending` when the offer was accepted but had not
  settled within the bounded three-second wait, `not_applied` with a reason
  (`not_started`, `inactive`, `cancelled`, `closed`, …) when it was refused, and
  `unsupported` when the child's runtime route cannot take live input at all.
  Steering starts no turn, forces no answer and is exclusive with every other
  parameter, including `description`; a queued or running instance still rejects
  `message` and `close`. A foreground child can be reached by neither steer nor
  stop — it blocks the parent's own turn, so only cancelling that turn ends it.
  The mailbox is in-process and never persisted: it is closed at every
  detached-turn termination path and is never handed to the max-turns wrap-up
  continuation, and a started turn with no live mailbox — including after a host
  restart — answers with a truthful negative receipt rather than a retryable
  one. The turn envelope now publishes `AgentManage.steer`. Stop behaviour is
  unchanged.

- **Breaking: rename the `AgentSend` tool to `AgentManage`.** The tool that
  continues, closes, stops, inspects and acknowledges a persistent subagent
  instance is now `AgentManage`; its modes, parameters, results and behavior are
  unchanged. There is no alias and no compatibility shim: calling `AgentSend` is
  an unknown tool. Rename it in `tools.allowedTools` and `tools.disallowedTools`,
  in subagent profile tool lists, and in any prompt or identity file that names
  the tool — a stale allow entry grants nothing, and a stale deny entry no longer
  denies the renamed tool. A subagent tool list that still names `AgentSend`
  fails config validation with the migration message, and `doctor` reports the
  rename for the global tool policy instead of calling it an unknown name. The
  turn envelope now publishes `AgentManage`, `AgentManage.background`,
  `AgentManage.inspect` and `AgentManage.ack`. Process-job records and
  transcripts written before the rename keep the old tool name: they still
  validate, load and render as history, and nothing emits it again.

- Add subscription burn-pace reporting to the `ProviderUsage` tool and the web
  console usage meters. Both surfaces share one constant-rate projection
  anchored at the measurement: per-window pace (1 = on track), a projected
  run-out timestamp only when ahead of pace together with its lead time before
  the reset (`3d 2h` shape, also inline in the meter line and the tool
  warning), a neutral unused-share note for windows clearly under pace, and
  `ahead`/`unsustainable` (1.5x and above) warnings. Meters also show an
  on-track tick per bar and a one-decimal pace chip beside the percentage. The
  v1 snapshot transport is unchanged and on-track meters stay quiet.

- Make the `AskUser` and `AgentManage` tool descriptions decision-bearing. `AskUser`
  now states when to ask — before work whose scope, destination or irreversible
  effects depend on a missing decision — instead of only listing mechanics, and
  it is exposed ahead of the channel send tools. When the host admits `AskUser`
  but the surface cannot serve it, the turn envelope now says to put the question
  in the final reply with numbered options. `AgentManage` is described as five
  explicit modes (continue, close, stop, inspect, ack) matching its handler, and
  every parameter carries its own schema description. No tool contract, schema
  shape or handler behavior changed.

- Upgrade the pinned Pi AI and Agent Core dependencies to 0.87.0 with no
  config change. Pi replaces the low-level `shouldStopAfterTurn` loop hook
  with `finishTurn`, which stays off the harness options the runtime builds
  on, so the local max-turn ceiling is unchanged. Unknown OpenAI-compatible
  endpoints no longer receive strict tool schemas unless they advertise
  support, while capable built-in models keep strict tools.

- Add a Markdown blog to the marketing site at `/blog/`, with an index,
  article pages, RSS, sitemap entries, and per-post social cards. The
  collection ships empty and the index reads intentionally until the first
  post lands; the authoring contract lives in `marketing/BLOG.md`.

- Fix `subagents.maxTurns` and `subagents.definitions[].maxTurns` rejecting
  the advertised 400 ceiling. The loader now accepts the full 1–400 range the
  generated schema describes, so a config already set to the published maximum
  loads instead of failing with a "between 1 and 200" error. Values above 400
  are still rejected, and `subagents.instances.maxTurns` (1–500) is unchanged.

- **Breaking: rename the built-in `hound` web provider to `local`.** Select
  `tools.web.search.backend: "local"` and `tools.web.fetch.provider: "local"`;
  the old `hound` value fails with a migration error naming the new value. For
  search this is a pure rename. For fetch it is not equivalent: the removed
  `hound` fetch path (robots preflight, no retries, forced
  document-only/render-never) is gone and `local` keeps the classic behavior
  (standard retries, no robots preflight, configured render mode honored).
  Update a `hound` fetch selection only if that posture is acceptable.

- Fix `WebSearch` fallback chains dead-ending on a refused local provider. A
  throttled or robots-denied local search now advances to the next configured
  backend and still runs alternate queries against it, instead of stopping the
  whole call. Brave and Mojeek left the local engine pool because their only
  search paths are robots-disallowed for every user agent, leaving a single
  DuckDuckGo engine, so healthy searches no longer report `partial`.

- Clamp over-long BuJo capture memory text on the host instead of rejecting the
  whole extraction. The structured-output capture schema enforced the
  160-code-point bound as a tool-call constraint, so one long sentence failed
  validation and discarded every other memory submitted with it; with the
  memory LLM limited to a single turn the model could not act on the validation
  feedback, and the run surfaced the misleading `max turns reached`. Memory text
  beyond the bound is now trimmed, restoring the tolerance the pre-structured
  capture path applied. Trimming, character-class, and emptiness rules stay
  strict, and structural fields such as entity ids are still rejected rather
  than truncated. When clamping makes two otherwise distinct memories
  indistinct, only the colliding candidate is dropped; memories the model
  itself authored as indistinct still fail the whole attempt.

- Let `WebSearch` report how domain constraints are handled per provider.
  `site:` operators in the query text and the `domains`/`exclude_domains`
  parameters keep travelling as query-text operators, which Parallel honours
  server-side; coverage now reports the per-provider mechanism in
  `filterSupport.domains` with the effective lists in `requestedFilters`.

- Raise the configurable ceiling for `subagents.maxTurns` and
  `subagents.definitions[].maxTurns` from 200 to 400. Long single-run
  implementation work could exhaust its turn budget while an operator was
  already configured at the previous maximum, leaving no configuration
  response available. Wall-clock runaway remains bounded by
  `subagents.timeoutMs`, and turns per persistent instance remain bounded by
  `subagents.instances.maxTurns`. No default changes, so existing deployments
  behave identically.

- **Breaking: remove the first-party terminal renderer.** Remove `mono-agent tui`,
  the `mono-agent-tui` binary, and `@mono-agent/tui`; use `mono-agent web run --loopback` for
  live operation, `mono-agent runs list|show` for bounded offline diagnostics,
  and `mono-agent config` for resolved configuration. Keep the shared `tui.*`
  operator endpoint and wire identifiers used by web, ACP, and jobs clients.

- Add a deliberate `MemoryRecall` original-query mode to configured per-turn
  memory, reusing the bounded automatic lookup after a safety abstention without
  changing ordinary query-local search or capability-free programmatic recall
  tools. Preserve existing graph expansion and count delivered IDs once per turn,
  including explicit recall through shared non-graph writable stores.

- Add read-only `mono-agent runs list` and `mono-agent runs show <run-id>` diagnostics for trusted local run artifacts. Output is capped, terminal-safe, scans high-confidence credential shapes, is available as stable JSON, and remains offline without starting providers.

- **Breaking: retire first-party Supermemory integration.** Remove the
  `@mono-agent/memory-supermemory` package, active backend/config/env surfaces,
  backend-specific runtime/CLI/doctor/trace/fleet behavior, and automatic official
  MCP injection without selecting a replacement. Active legacy intent fails closed
  with secret-safe migration guidance, including direct programmatic composition;
  an exact empty JSON tombstone and blank retired env assignments remain inert.
  Generic `MemoryStore` injection, manually configured MCP servers, and local
  none/Lite/Journal/BuJo behavior remain. The upgrade performs no fallback, export,
  remote data migration, or remote cleanup; existing remote data is untouched.

- Fix managed subagent cancellation settlement so a newer terminal release
  publication is durably rearmed after an older publication finishes, without
  releasing capacity or waking the parent early.

- Give a subagent run that exhausts its per-run `maxTurns` budget one bounded
  wrap-up continuation (3 turns, inside the existing `timeoutMs` guard) with
  an explicit commit-and-report instruction, instead of ending with no report,
  no commit and no statement of position. The parent's tool result carries the
  wrap-up's final text, which budget was hit with turns used vs. allowed, and
  whether the wrap-up succeeded, failed, or was unavailable. The `usage_limit`
  classification, defaults, ceilings, and timeouts are unchanged.

- Keep active console conversation refreshes responsive by reading validated job
  summaries instead of repeatedly parsing retained transcripts.
- Keep large console responses responsive with adaptive streaming batches capped
  at 250 ms, while retaining immediate search visibility after settlement.
  Keep retries from modifying messages that another writer settled or reassigned.

- Fix the web console to keep events responsive as transcripts grow and preserve
  SSE connections through ordinary socket backpressure with bounded memory.

- **Breaking: remove first-party Phoenix/OTLP export.** Remove the bundled
  exporter package, `observability.exporters`,
  `MONO_AGENT_OBSERVABILITY_EXPORTERS`, `mono-agent backfill`, exporter status,
  and the OpenInference mapping subpath. Keep bounded local JSONL recording,
  run history/audit/report, trace-source discovery, failover normalization, and
  provider-neutral `RunExporter` composition. Active legacy settings now fail
  with secret-safe migration guidance; inert empty leftovers remain accepted.

- Let a configured `runtime.compaction.triggerRatio` up to `0.95` take effect on
  large context windows by deriving the safety headroom as 10% of the window
  (`16,000`-`48,000` tokens) instead of 25% (`16,000`-`96,000`).

- Let omitted `runtime.compaction.triggerRatio` settings default to `0.90` so
  large-window models compact later; the 16,000-token headroom floor still sets
  the trigger to 112,000 tokens at a 128,000-token window and 16,000 tokens at a
  32,000-token window.

- Replace the marketing site’s inactive PostHog integration with native Astro Vercel Web Analytics, preserving explicit opt-in, browser privacy signals and withdrawal controls; simplify reporting to basic page views.

- Connect marketing and documentation links to mono-agent.dev and docs.mono-agent.dev, with a permanent redirect from the former marketing host.

- Align marketing canonicals, social metadata and crawler endpoints with the live production origin, clarify AI-companion/framework search metadata, and prevent indexing of Vercel preview aliases.

- Extend the marketing site and README with a shared responsive agent overview, companion-led positioning, and opt-in PostHog events with privacy controls.

- Add the standalone static marketing site source for the
  `mono-agent.dev` domain. The isolated `marketing/` Astro app renders one
  crawlable page centered on a schema-checked `mono-agent.config.json`
  blueprint, framework/package composition, deliberate memory tiers, explicit
  model routes, local run evidence, a source-linked harness comparison, honest
  setup, FAQ, and GitHub/docs calls to action. Tested SEO metadata, a social
  card, sitemap/robots, and a dedicated CI lane protect the static output. The
  harness comparison leads with Hermes and OpenClaw, with additional coding
  harnesses, no-JavaScript content, native FAQ disclosures, and command copying. A shorter mobile-first layout adds a compact disclosure menu, a
  refined mark and CTAs, a coherent responsive type scale, SVG link arrows, and
  building-block cards that lift and toss through a compact native-scroll deck,
  with static pause, keyboard, reduced-motion, and no-JavaScript layouts.
  GitHub-marked CTAs, a mobile-optimized transparent matte-stone
  hero, compact self-hosted OFL fonts, and real desktop console UI imagery with
  clearly labelled synthetic data and source-build availability.
  Shorter CTAs, a single-line JSON caption, consistent FAQ spacing, and a tighter
  mobile deck reduce clutter; cached geometry and compositor transform updates
  avoid repeated card measurements during scrolling.
  Position the site around ongoing agent work and TypeScript composition, with
  shared project context, delegated work, and retained execution evidence as
  concrete benefits. Keep the JSON blueprint prominent, compare architectural
  approaches honestly, and correct availability labels against v0.22.0.
  The marketing site is deployed at `mono-agent.dev`, with documentation at
  `docs.mono-agent.dev`.
- Let automatic memory recall answer directly scheduled temporal questions with
  valid clock times while preserving exact event identity and abstaining on
  qualified, compatibility-hidden, or conflicting schedule payloads; keep raw
  candidates available through `MemoryRecall`.

- Let `WebSearch` request an optional ISO country localization preference,
  defaulting to no requested country. Apply documented DuckDuckGo regions,
  carry advisory Parallel intent, and skip unsupported providers or Hound
  engines before dispatch instead of silently returning untargeted results.

- Improve local web extraction with Hound-derived content-link prioritization,
  title and main-content fallbacks, and Markdown tables that retain links and
  code. Keep rate-limit and access refusals terminal instead of retrying or
  forwarding the same fetch to another provider, including binary login pages.
  Reject image-only extraction without visible text, preserve ordinary search
  URL parameters, and retain native Hound aggregate cooldown evidence.

- Fix unrelated provider turns blocking history admission and cancellation
  publication when conversation keys share a lock shard. Concurrent writers
  sharing history must use v0.20.0 or later; stop older writers first.

- Replace opt-in external Hound RPC with built-in Node DDG/Brave/Mojeek search
  and HTTP-only fetch. Gate/admit each request, account for robots/engine sends,
  report partial engine coverage, and enforce fail-closed Hound-only robots.
  Remove obsolete endpoint settings: JSON/env/direct callers receive an explicit
  migration error without contacting a service. Default providers are unchanged.

- Keep model-guided BuJo capture faithful to speaker, evidence, and preference
  scope; distinguish corrected reports from actual state changes and avoid
  turning observed outcomes into causal proof, without extra model calls or a
  storage-schema change.
- Give strict BuJo extraction the durable completed-turn admission instant as
  host-owned observation context, reused across retries, and guide extraction
  and reconciliation to retain material dates, relative phrases and anchors,
  uncertainty, negation, event scope, and distinct repeated events without
  presenting receipt time as event time or trusting timestamps in quoted text.
- Make strict agent-host BuJo extraction and reconciliation request the runtime's
  schema-guided `StructuredOutput` result while retaining authoritative strict
  validation and whole-turn atomicity. Accept a successful terminal structured
  submission at a one-turn ceiling, fail closed when the selected structured
  path returns no result, and keep direct Ollama memory completion on its
  validated JSON-text path.
- Keep independent BuJo facts that share an explicit speaker-attribution preamble
  from being rejected as duplicate variants, while preserving whole-batch
  rejection for actual near-duplicates, conflicting values, and negations.
- Let automatic direct-fact recall use finite first-party reported properties,
  choices, and work/live locations while rendering their attribution unchanged;
  require exact textual reporter identity, reject compatibility-hidden unsafe
  syntax, and keep ambiguous corrections and conflicts out of automatic context.
- Reject memory E2E corpus/split selections with no groups before provider
  setup, build, or benchmark execution instead of reporting a successful
  zero-trial run.
- Add opt-in LoCoMo memory diagnostics with ordered source exchanges, one
  capture pass per conversation within a run, independent question histories,
  source timestamp-bound admission clocks that retries cannot shift, and exact
  completed-result reuse. Retry only positively identified local capture
  failures, including fulfilled strict calls that omit or cannot project their
  required structured result, through the native durable schedule without
  accepting fallback text. Use a plan-bound 30-second embedding deadline that
  matches the native memory provider default while keeping deadline and
  cancellation failures terminal. Report lexical scores separately from unmeasured semantic
  quality and expose capture, retrieval, and budget limits.
- Keep memory E2E strict capture on the runtime's authoritative structured
  result, including reconciliation projection, and pin real requests to SSE
  with no transport retry. Report output reservations as provider hints and
  refuse known Codex routes that cannot enforce the requested wire output cap.

- Return managed `WebSearch` and `WebFetch` results as a compact JSON envelope
  with `status`, host-written summary, untrusted content or results, source and
  coverage metadata, and typed `next_actions`. Add deterministic `WebFetch`
  `focus` block filtering and bounded `include_links` from static HTML
  extraction; both reuse the cached extraction without added requests.

- Fix an explicitly remembered fact being silently lost when capture later
  refined it. A `Remember` write is content-addressed — its id is the SHA-256 of
  its own text — but reconciliation could merge new wording into that bullet in
  place, leaving the id asserting a hash of text it no longer held. Remembering
  the original fact again then matched that id and reported a false duplicate,
  so the fact was never stored. Reconciliation now keeps a remembered bullet
  exactly as written and records the refinement as a separate memory, which is
  linked to the original when it is close enough to be threaded. Refinement is
  not treated as contradiction, so the remembered fact is never invalidated or
  superseded, and ordinary (non-remembered) memories still merge in place as
  before. This protects new reconciliation only: records already rewritten this
  way are not detected or repaired, and a capture already queued before the
  upgrade can still apply its original in-place edit when it is replayed.
- Report memory lifecycle state in `MemoryRecall` results. Recall returns
  completed, scheduled, and migrated records alongside open ones, but the tool
  previously showed only a score and the text, so a finished or deferred item
  could read as a current fact — a distinction automatic recall already made
  through its status-bearing bullet marker. A result whose status is not `open`
  is now prefixed with that status, and structured results carry `type` and
  `status` when the backend supplies them. Open records render exactly as
  before, a backend that reports neither keeps its previous result shape, and
  which records are retrieved, ranked, or excluded is unchanged.

- Let a cron job declare a deterministic `preflight` argv evaluated before the
  model responder. `{"run":false}` ends the firing as `skipped_gate` with no
  model turn or notification; `{"run":true,"input":"…"}` runs the job with the
  input appended in one `<preflight-input>` block. Every gate failure — non-zero
  exit, signal, spawn failure, timeout, malformed verdict, or output over the
  caps — fails open with the plain prompt and records a bounded code-only audit
  record per firing. Bound it with `preflightTimeoutMs` (default 5000, cap
  60000), separate from `maxRunMs`; a manual run always runs and keeps the input.

- Recognize scope-qualified choice questions in automatic memory recall, so
  `What color did Mira select for the Velin launch?` can be answered by a
  record that names both the property and the scope. A scope is not a property,
  scopes are compared conservatively so distinct projects, numbers and
  identifying prefixes such as `A-team` stay distinct,
  and contradictory values for the same subject/property/scope abstain instead
  of injecting either. Unscoped behaviour, score thresholds, caching and the
  `MemoryRecall` tool are unchanged, and no extra retrieval or model call added.

- Make supported Anthropic prompt-cache retention one hour by default, including
  child routes. Set `providers.piNative.cacheRetention` to `"short"` to opt out
  of the higher cache-write price; resolved settings override Pi ambient env.
- Replace WebSearch `auto` routing with explicit provider names or ordered
  chains, defaulting to Parallel then local Ollama; keep keyless engines opt-in.
  Report the previous explicit chain when migrating an `auto` configuration.
- Add anonymous Parallel MCP search and extraction with bounded, sandbox-gated
  transport, batched search alternates, run-scoped sessions, and optional
  credential environment variables. Keep local WebFetch as the default and
  reject incompatible Parallel-only raw, header, and browser options.
- Make WebSearch providers source-registerable without chain-body changes,
  preserving request budgets, relevance gates, and provider cooldowns.

- Fix turns waiting forever behind cancelled or failed continuity publication:
  return a retryable error after 30 seconds by default without bypassing pending
  history, with a host-overridable wait budget and bounded progress warnings.

- Remove `Monitor` / `MonitorStop`, their CLI and console surfaces (breaking).
  Use background process jobs for finite work. Legacy `monitors` config is
  accepted with a deprecation warning but has no effect; historical storage
  remains dormant. Old conversations containing monitor activity stay readable,
  but that activity no longer renders and is discarded if ordinary recovery
  rewrites its message.

- Fix `WebSearch` budgets to charge answered searches, refund failed providers,
  and count Ollama endpoint probes once. Bound network dispatches separately
  and include provider failures in budget-exhaustion messages.
- Fix `WebSearch` tight-budget snippet truncation to keep the visible truncation
  marker for highly escapable content instead of emptying the snippet, while
  staying within the 64 KiB structured results bound.

- Fix conversation render crashes when switching between cached transcripts of
  different shapes. Add local technical details and copyable diagnostics to the
  conversation recovery panel, without uploading error reports.

- Add an isolated, opt-in conversational memory benchmark with production
  completed-turn capture, readiness checks, recall tools, and five baseline
  arms. Keep offline contract results separate from unmeasured model quality.
  Bound provider waits and cleanup, retain uncertain stores, and rebuild a
  source-pinned dependency closure before real-provider admission.

- Record structured benchmark provider-failure categories on meter events,
  trials and summaries without storing raw errors, and stop further provider
  admission after a fatal auth/quota failure while still cleaning up owned
  stores. Remaining trials report as unstarted, never as quality results.

- Let the opt-in memory benchmark select an explicit Pi auth file with
  `--pi-auth-path` for real runs, wired into both model runtimes through the
  existing credential resolver. Plans bind only its fingerprint, never the
  path or credential bytes. Finish the standalone command after its report is
  durable even when successful provider transports retain process handles.

- Let `AgentSend` accept and ignore an optional `description` when stopping a
  subagent, and explain invalid stop requests with specific codes and messages.

- Tolerate transient discovery gaps in the web console. Inconclusive
  presence samples no longer drop a discovered agent at once, so a busy
  event loop or a briefly missing endpoint does not read as a dead agent.

- Require every pull request to file an `Unreleased` changelog entry, cut
  release notes with a refusing-when-empty script, and publish the filed
  section as the GitHub Release body.

- Preserve local lexical memory matches during recognized embedding-provider
  outages, while clearly marking automatic and explicit recall as degraded,
  keeping statusless recall strict, and warning instead of serving meaningless
  fragments when the automatic-context byte budget is too small.

- Let the read-only `ProviderUsage` tool force a current quota read with an
  optional `refresh: true` argument; absent or `false` keeps the five-minute
  cached read. Forced reads join the shared in-flight fetch and never bypass
  error backoff or `Retry-After`; the tool still changes no routing and
  purchases no quota.

- **Breaking: simplify framework configuration, runtime and memory contracts.**
  Remove inert permission/recall options, prose-triggered effort escalation,
  process-global tool configuration (direct public tool execution now requires
  an explicit `ToolContext`), legacy flat runtime settings, the legacy
  memory-write protocol and the standalone memory-recall binary. Phoenix moves
  to the explicitly installed, matching-version `@mono-agent/observability-phoenix`
  extra. Operator streaming, wire types, previews and channel redaction share
  canonical implementations. See the [migration guide](./docs/reference/framework-simplification-migration.md)
  before upgrading an existing consumer.

- Upgrade the pinned Pi AI and Agent Core dependencies to 0.86.1 with no
  config change. Pi now carries request prompts and tool declarations in the
  transcript's system messages; the runtime replays them through Pi's
  transcript helpers. The Meta (Muse Spark) and Radius providers join the
  advertised catalog, `opencode-go:deepseek-v4.1-flash` resolves natively with
  effort levels low/high/max, and agent-level retry delays are capped at 60
  seconds.

- Fix persistent subagent instances created with `Agent` `verification` on
  hosts without a working sandbox engine so closing the instance and
  continuing it with an acknowledgement no longer fail with
  `subagent_recovery_policy_unavailable`. Verification observation still
  withholds workdir and report facts without a working sandbox, and recovery
  inspection no longer claims parent verification is required when the
  observation policy is unavailable.


## 0.22.0 — Persistent subagents and Projects (2026-09-16)

### Persistent subagents

- Persistent Agent/AgentSend support detached process-job execution and exact-origin wakes, retaining busy ownership after unresolved cancellation.

- Let persistent children ask their parent for direction with child-only
  `AskParent`. Questions are durable before the child turn ends, and Agent results
  return successful `awaiting_reply` with structured question details. Reply with
  ordinary `AgentSend` in the same session; failed replies preserve the question.

- Keep a subagent's own context across conversation turns with
  `Agent({persist: true})` and `AgentSend`. Persistent instances survive restarts,
  appear in the Session envelope, and enforce idle expiry, capacity, turn limits,
  and exclusive execution. `AgentSend` can close an instance when work is done;
  `restart --clear-sessions` clears their registries and transcripts.

- Let `Agent` calls select a model from `subagents.models` and set effort for
  configured, authored, or general-purpose helpers. Call-time values override
  profile pins; unpinned children inherit the parent's effective model and effort.
  Report requested and executed routes when a child route is pinned or overridden.

- Recover restart-safe persistent subagent ownership, let the parent stop a
  busy persistent subagent and resume it later, bound a detached child's
  foreground commands by its process job, and keep turn-continuity
  publication resilient when a handoff races the parent.

- Show detached subagents as lifecycle rows with a scrollable progress card,
  fold the background launch call into its job-started row, and show the
  child-busy notice only for terminal jobs.

- Badge a subagent's model and effort from delegation start, show run
  attribution only for deviations, and mark a conversation's model changes in
  its transcript.

- Compact context mid-turn, not only before the turn, so long delegated runs
  stay within budget without waiting for a turn boundary.

### Projects and tags

- Add Projects to the web console: per-agent named containers of conversations
  with a free-text context (at most 4,000 characters) that is prepended,
  operator-facing text only and at dispatch time, to every turn of every member
  conversation, so existing conversations pick it up on their next turn. The
  Dashboard lists projects between Running and Recent, a project page shows the
  context card and member conversations, and the conversation menu moves chats
  in and out. Archiving a project hides its entry while keeping chats,
  membership, and injection; deleting one detaches its chats back to the agent.
  Project summaries carry conversation, running, and monthly-priced-usage
  counts over `GET/POST /api/v1/projects`, `PATCH/DELETE
  /api/v1/projects/:id`, thread `projectId` membership, and
  `projects.changed` events. Storage migrates to schema 26
  with `projects` and `threads.project_id`.

- Add project colors, a tinted chat badge, and persisted join/leave/move markers.
  Membership changes wait for the active turn boundary; steering retains frozen
  project context. Busy deletion and pending-destination archival return conflicts.
  Add authenticated, source-scoped console project/conversation MCP tools with
  atomic create-and-attach and operation receipts, plus `SearchConversations`
  (the search bar's full-text search) and archived/limit options on
  `ListConversations`. Storage appends migration 27.

- Label a conversation that belongs to a project wherever it is listed: on its
  row in the console's conversation list and archive shelf, on its card in
  Active now, and on a search hit. Conversation summaries carry the project's
  name as `projectName`, so a card for another agent's project can name it
  without that agent's project list. The chat header's project badge is set in
  sentence case at the conversation title's left edge.

- Add agent-scoped conversation tags, polish conversation status and inline
  tags, and move the model-change notice above the composer input.

- Keep the dashboard Projects section collapsible with persisted state, close
  an open project page with a right swipe on mobile, and allow console
  project tools during background wakes.

### Dashboard and installed console

- Replace the agent rail and conversation sidebar with one Dashboard where
  Running speaks for the whole fleet, with device-local unread marks, settled
  reply excerpts up front, and a phone layout tightened from use.

- Focus dashboard search on results, omit idle Completed statuses from
  conversation rows, and open conversations straight from PWA notifications.

- Apply one palette across the console with cron jobs in the conversation
  list, and refresh the PWA console icon.

- Keep the installed console's status band aligned with its header on phones
  and tablets, tolerating sub-pixel drift and system-bar panning, and align
  mobile PWA Back with screen navigation.

- Sort Automations by recent invocation, and explain pending cron-Reply
  collisions with friendly copy carrying the pending-since time.

### Background jobs in the console

- Stack background jobs by conversation and show active jobs by default, with
  the job lifecycle visible in response activity and wakes rendered
  chronologically.

- Hold a process-job wake receipt until its follow-up turn is admitted, so a
  wake never lands before the work it announces.

- Widen and align the job card's tool-call list, keep job accent to Activity
  rows, and say when a background job has produced no output yet.

### Usage, cost, and providers

- Meter subscription usage in compact agent settings and a `ProviderUsage`
  tool, with GitHub Copilot meters over OAuth quota scoped to activated
  providers.

- Show completed agent-job cost, surface active provider usage in the context
  popover, and compact the settings touch controls.

- Stabilize tool definitions for prompt caching, add opt-in Anthropic cache
  retention, and route `deepseek-v4.1-flash` through the opencode-go catalog
  supplement.

### Input, replies, and platform

- Keep unsent composer text across app restarts, fix Enter behavior alongside
  cancelled-turn continuity, and keep a waiting follow-up at its turn's foot
  sized like a user message.

- Preserve reasoning-split replies with paged change markers, and keep a
  thought from splitting a live reply's sentence.

- Accept audio uploads as agent attachments, including Voice Memos reported
  as `audio/x-m4a`.

- Supersede stale reply-file publish failures on retry, record transcript
  markers as rows the agent can see, and move onboarding browser-first with
  explicit web sharing.

- Publish systemd dotenv snapshots with session environment attestation, and
  tolerate transient operator probe failures without dropping the agent.

### Tool output and model labels

- Per-tool output truncation now persists the full output in the configured
  app. Bash, Exec, NodeRepl, Read, WebFetch, Grep and Glob trim oversized
  results at their own character/line caps long before the 256 KiB tool-payload
  guard, and the code path that saves the trimmed remainder to disk only knew
  how to write under a `toolArtifactDir` that the configured app never sets —
  so the console saw `[truncated Bash output …]` with no file behind it. The
  per-run host artifact sink the payload guard already receives is now attached
  to the run's tool context and preferred by that spill path, so the full output
  lands under `artifacts.dir/tool-output/<runId>/` and the retained text ends
  with `Full output saved to: <path>`. Hosts that configure `toolArtifactDir`
  directly keep the previous behavior.

- An over-cap `Agent` (subagent) result is now spilled to the run's tool-output
  artifact directory instead of being silently cut. The retained tool result
  kept its 12,000-character answer cap and 24 KB byte cap, but the text beyond
  them was simply dropped — a long research report from a subagent lost its
  tail with no way to recover it. When the answer exceeds the cap, the activity
  log is elided, or the byte cap fires, the complete result is written through
  the same host artifact sink the tool-payload guard uses, the retained text
  names the file directly under its header
  (`[result truncated; full result saved to: …]`), and the path is recorded as
  a `tool_payload_saved_paths` artifact reference in tool history. Without a
  sink the text says the full result was not saved.

- Conversation rows now show compact current model and effort labels across the
  dashboard, running cards, and search results. Subagent activity shows a smaller
  per-call route label, retaining fallback warnings and effective-effort details.
  Model versions remain visible, with signal bars reflecting each model's
  advertised effort levels (text when unknown). Phone layouts give delegation
  tasks priority over their compact routing and timing metadata.

## 0.21.1 — Image cap and upload fixes (2026-09-10)

- Cap every inline image handed to a model at 2,000 px per edge, down from
  8,000 px, and apply the same normalization to MCP tool results. Anthropic
  tightens its per-image dimension limit from 8,000 px to 2,000 px once a single
  request carries more than 20 image blocks, counting images inside tool results
  and every image replayed from earlier turns. A screenshot-heavy conversation
  crosses that threshold easily, and one oversized capture then rejected the
  whole request with an `invalid_request_error` that no retry or model failover
  could clear, leaving the conversation permanently stuck. MCP screenshots
  previously bypassed dimension checks entirely because they were measured only
  in bytes, so a wide desktop capture passed every guard. Images already within
  the ceiling are forwarded byte-identical, and source files are never modified.

- Quiet the background-job surfaces: drop the empty-body padding, redraw
  event rows without the quote-bar stripe, and stop listing host-local
  artifact paths the console cannot open.

- Stop declaring `Content-Length` on Slack external file uploads.

## 0.21.0 — Turn continuity and console scale (2026-09-10)

### Continuity and recovery

- Preserve natural conversation continuity after any admitted, non-isolated run
  settles as cancelled or failed before its success commit. The next turn
  receives a 48 KiB redacted account of the request, partial assistant output,
  completed tool pairs, in-flight work, omissions, and typed settlement
  provenance; durable Pi epochs rotate so provider state and canonical history
  stay aligned. Cancelled and failed turns remain excluded from memory capture,
  while `RunHistory` and `SessionHistory` keep the deeper evidence.
  Partial assistant collection stays incrementally bounded to an 8 KiB UTF-8
  prefix on every run, with omissions counted per assistant runtime event.
  Runtime/provider cancellation or failure codes and details remain only in
  tag-safe JSON explicitly framed as untrusted evidence and cannot select host
  provenance. A hard process death that never unwinds through the harness
  remains artifact/web reconciliation only and cannot publish canonical history.

- Resume warm durable Pi sessions after cancelled or transiently failed turns,
  keeping model-override conversations on a warm session bound to the
  requested model, and keep the primary's durable Pi session when fallbacks
  are configured.

- Preserve and account for compaction summaries across turns, guide
  interrupted-run recovery in the app, surface the policy reason when
  `PublishReplyFile` rejects a file, and reconcile deferred tool history
  writes so late results land safely.

### Search, models, and effort

- Add explicit Ollama Web Search alongside the existing SearXNG, Codex, and
  keyless routes. Preserve `auto` as SearXNG → Codex → keyless, repair the
  canonical nested SearXNG config while retaining its legacy endpoint alias,
  bind hosted Ollama bearer credentials to the exact official origin, and keep
  strict-provider failures visible. WebFetch now adds deterministic charset and
  parser handling, safer HTML-to-Markdown conversion, structured failures, and
  explicit browser-first rendering through an isolated `agent-browser` session
  without treating authentication or access challenges as bypassable.

- Bound every WebSearch backend to 4,000-character marked snippets and a 64 KiB
  ranked body, pass Ollama the caller's result limit, and preserve complete
  trust framing. Oversized text tool results now retain a framed UTF-8-safe
  head/tail sample, while configured app runs persist raw blocks best-effort in
  owner-private `tool-output/<runId>` files that can become opaque
  `SessionHistory` references. Publication creates and verifies directory
  components individually at mode `0700`, accepts pre-existing owner-controlled
  components only when they are not group- or world-writable, rechecks the
  run-directory identity after opening, and removes identity-proven files after
  final validation failure; Node's lack
  of fd-relative `openat` leaves a documented residual same-user rename window.

- Extend the configured app's startup-and-hourly artifact retention sweep to
  own raw `tool-output/<runId>/` directories under the existing
  `artifacts.retention` age, count, and dry-run policy. Selection is path/mtime
  based so aged recordless orphans are cleaned; running, uncertain, or recently
  modified directories are kept conservatively, symlinked or unsafe paths fail closed, and
  pruned opaque `SessionHistory` references degrade to `available: false`.

- Make web-console model routing explicit per run: requested, attempted, and
  answering models, classified fallback/retry history, Pi's effective thinking
  level, and nested subagent attribution are now visible without exposing raw
  provider diagnostics. Standalone process-job and Monitor revival turns now
  reuse the conversation's remembered web model/effort snapshot.

- Resolve inherited reasoning effort per selected model route. Model-only web,
  Slack, Telegram, cron, and webhook overrides now keep `runtime.effort` only
  for the configured primary or a model whose advertised ladder admits it;
  configured fallbacks use their own pinned effort or provider default. The web
  console labels provider-default inheritance accurately, and explicit effort
  overrides remain unchanged.

- Upgrade the exact-pinned Pi AI, Agent Core, and TUI dependencies to 0.85.1,
  exposing GPT-6 Astra as `openai:gpt-6-astra` for OpenAI API keys and
  `openai-codex:gpt-6-astra` for Codex subscriptions. Adopt Pi's corrected
  30-minute long prompt-cache request shape for GPT-5.6+ OpenAI Responses
  models, plus its fullscreen Alt-wheel and list-hover TUI fixes.

- Expose prompt-cache measurements, stabilize provider prompt caching, keep
  tool definitions stable across turn admission, and add opt-in Anthropic
  cache retention with per-request cohort summaries.

- Enable keyless provider auth in the operator adapter.

### Console performance and sync

- Serve the console faster: compress responses, cache immutable assets,
  refresh only what each event invalidates, and read threads through indexes
  of turns by thread and messages by turn.

- Resync cheaply: boot from one bucket with thread-event summaries and shaped
  transcripts, then stay current through a sync core of conversation cache,
  subscribed stream, conditional resync, and on-device persistence.

### Conversations and input

- Add per-agent web-console defaults for the model and effort of new
  conversations, with SQLite persistence, config/override source labels, and a
  one-click revert to resolved config. Existing threads and non-web channels
  remain unaffected.

- Preserve no-expiry `AskUser` waits in web and remote-TUI turns by removing
  Undici's implicit five-minute inactivity deadline from long-lived operator
  streams. Host-wake delivery keeps its explicit ten-minute request bound.

- Stream message deltas to the subscribed thread, time the Activity header by
  the turn's wall-clock window, and keep the console mounted across switches
  with scroll reset and explicit loading and recovery states.

- Reconcile the selected conversation after the first stream ready, and show
  pending state while restoring and creating conversations.

- Add an explicit Steer action to the composer, shown only while a turn runs.

- Restore live input for interactive model overrides, and make live-input
  consumption settlement reliable from entry id to acknowledgement.

- Migrate both schema-17 message layouts safely.

- Coalesce consecutive monitor activity turns, avoid redundant status wakes,
  and preserve meaningful web replies before terminal no-ops.

### Process jobs, cron, and memory

- Fold the process-job card into the activity log, show live output tails,
  drop the trailing progress indicator after running jobs, keep workflows
  moving after background jobs complete, and show the current conversation
  and background-job status together.

- Answer cron results from the console with a simpler footer, render imported
  cron reply context as a card, show a quiet read-only cron schedule, and
  hide silent cron runs at the storage read boundary.

- Browse the memory journal within bounds with evidence routing, naming
  memory tools in guidance and showing cursor and coverage in text.

### Console appearance and devices

- Stabilize per-chat model selection, hide removed agents and embedding
  models without losing selector focus, and keep the persisted catalog model
  selected.

- Polish console drafts, model labels, attribution, and the composer model
  selector; keep a finished turn settled when its stale start arrives, keep a
  selected conversation at the bottom, and stop announcing an agent change on
  every discovery heartbeat.

- Name the installed console with reversible overrides, complete badge
  handling on Android, and align PWA chrome with the header.

- Add mobile drawer swipe gestures, streamline mobile conversation controls,
  keep the composer toolbar on one row, show the scroll control only when
  needed, and pin short chat composers to the bottom.

- Coordinate local agent research with reusable page slices, add a data mode
  with byte meter, fetch images once, load MCP apps on demand, and make
  automatic search resilient.

- Add provider re-authentication, preserve the provider-auth capability in
  bootstrap, verify authentication with safe login restart, and compact the
  scrollable provider-auth settings.

### Channels, lifecycle, and platform

- Add a Facebook Messenger channel plugin with signed webhooks, per-sender
  queues, typing indicators, and chunked Send API delivery.

- Add Linux systemd user lifecycle commands with hardened edge cases.

- **Breaking: framework self-configuration has been removed.** The dedicated
  SELF-CONFIG session, `ProposeAgentConfiguration`, `mono-agent tui --configure`,
  `/configure`, host-side proposal review/apply/restart transaction, and bundled
  `mono-agent-configure` skill no longer exist. Edit `mono-agent.config.json` or
  `IDENTITY.md`, run `mono-agent validate`, restart, and use the ordinary TUI.
  Existing `mono-agent-configure` selections are ignored at runtime and reported
  as waiting by validation so running consumers do not break. With index
  disclosure, active selected skill bodies load in full without `ReadSkill`
  until the retired selector is removed. Run
  `mono-agent install-skill --project --check`, then `--update` to retire exact
  manifest-owned legacy state. Modified or colliding copies are preserved and
  require operator resolution.

- **Breaking: the minimum supported Node.js version is now 24.15.0** (previously
  22.19.0). Node 22 bundles ICU 77, whose `windows-1252` decoder maps the C1
  bytes to raw control characters instead of the WHATWG code points, so
  `WebFetch` returned `U+0093`/`U+0094` where a cp1252 page meant curly quotes.
  ICU 78, shipped from Node 24.14.0 onward, decodes them correctly. Rather than
  carry two decoding behaviours across the supported range, the floor moves to a
  Node line that decodes retrieved documents correctly. Upgrade Node before
  installing or updating mono-agent.

## 0.20.14 — Release retry (2026-09-04)

- Ship the lockstep 0.20.14 release with no product change beyond awaiting
  durable monitor events in the race-sensitive tests.

## 0.20.13 — Release recovery (2026-09-04)

- Republish the 0.20.12 payload as 0.20.13 after the 0.20.12 run stopped
  before publication, isolating the post-timeout test from host scheduling
  latency.

## 0.20.12 — Pi-only runtime with provider catalogs (2026-09-04)

### Single Pi runtime

- **Breaking: mono-agent runs only its Pi implementation.** The `claude-sdk`,
  `claude-code-cli`, `codex-app-cli`, `opencode-app-cli` and `acp-stdio` runtime
  bridges are removed, along with the backend dispatch table. The ACP *server*
  bridge, `install-skill --target claude|codex`, `docs-mcp-pairing` and the Codex
  web-search backend are unaffected.

- **Breaking: model references are `<provider>:<model>`,** split at the first
  colon only. A leading `pi:` is canonicalized away; `codex:`, `claude:`,
  `claude-code:`, `codex-cli:`, `acp:` and `vercel:` are rejected at load with
  the replacement named.

- **Breaking: `runtime.executionMode`, `memory.llm.executionMode`,
  `runtime.routeSafety` and `runtime.fallbackModels` are retired,** together with
  their environment twins `MONO_AGENT_EXECUTION_MODE`,
  `MONO_AGENT_MEMORY_LLM_EXECUTION_MODE`, `MONO_AGENT_ROUTE_SAFETY` and
  `MONO_AGENT_FALLBACK_MODELS`. Each now fails at load with the exact repair for
  the surface it was set on — the environment variables name an environment
  repair (`MONO_AGENT_FALLBACK_MODELS` -> `MONO_AGENT_FALLBACKS_JSON`), not a JSON
  key the operator may not have — rather than a generic unknown-key error. One
  load names every retired key in one message, and every retired variable in one
  message, instead of one per run; a config carrying both stops at the key and
  names the variable on the next run. An empty assignment (`KEY=`) is still
  treated as unset.

### Provider-widened selection

- **New `providers` config map** declaring which providers an agent supports,
  widening selection to those providers' advertised catalogs instead of just
  `runtime.model` and its fallbacks. Each provider advertises at most
  `maxAdvertisedModels` models (default 100) unless it declares an explicit
  `models` allowlist. `ollama` and `lmstudio` are zero-config autodiscovered.
  Agents advertise it additively — a slim `providers` array on `/v1/info` plus a
  lazy `GET /v1/models` — with no wire-schema bump.

- **Per-conversation model and effort overrides persist server-side** (web store
  v10 → v12: v11 adds per-thread `run_model`/`run_effort`, v12 adds
  `agents.providers_json`), so a choice made on the desktop shows up on the phone
  instead of living in one browser's localStorage. The console selector groups
  and filters by provider.

- Harden the new selection surface: gate `providers` as a real boundary,
  canonicalize catalog choices, advertise only runnable routes, resolve channel
  projections once, measure the `/v1/info` payload instead of estimating it,
  stop the `/v1/info` budget from discarding valid configured routes, drop the
  configured-route ceiling, follow catalog cursors, honour thread overrides,
  stop rejecting catalog efforts, and let the environment override the
  provider map.

- Bind console catalog and thread writes to a generation and order them, so a
  failed write can neither destroy what it replaced nor read as a no-op, and
  keep agent invalidations compact.

- Gate subagent models on the provider map, withdraw dead run options, and
  stop `doctor` from false-warning on effort.

### Operate and migrate

- **Retired config keys, retired environment variables and non-Pi model
  references are migrated by hand.** Each fails at load naming its own repair —
  including the concrete replacement for a rejected model reference, which the
  parser knew and earlier builds discarded before it reached `doctor`, `validate`
  or the startup error. The load stops at the first failing class, so expect a few
  `mono-agent validate` passes per agent rather than one. See
  `packages/agent-runtime/MIGRATION.md` for the per-config checklist (config file,
  environment, and trigger frontmatter) and the deployment order, and
  `docs/reference/deprecations.md` for the retired-surface reference.
  `configVersion: 1` files are outside that checklist: that schema was never
  accepted by the shipped loader and is rejected whole, so re-author them.

- **Operator-authored text is bounded wherever a diagnostic quotes it back.**
  `doctor` and `validate` truncate every model, provider and reason they echo, so
  a mistyped megabyte in `runtime.model` no longer produces a megabyte of report.
  Webhook endpoint `name` and `path` are held to 255 bytes of printable
  single-line text — the cap POSIX already puts on a `webhook/<name>.md` file, so
  nothing authorable as a file is refused — and rejected rather than truncated,
  because silently shortening an identity changes which route a request reaches.

- Assert webhook endpoint identity where endpoints are built.

### Memory and monitors

- Add the `Remember` memory tool and refocus `SetConversationTitle`.

- Add conversation monitors with Monitor wake turns in web conversations,
  presented as compact activity.

## 0.20.11 — Inline console images (2026-09-03)

- Show images inline in console messages: render them as a grid inside the
  message with a single image uncropped, open full size with paging, counter,
  and download, and keep generated reply images so they survive their source
  deadline.

- Render a displayable raster image as just the image, moving file metadata
  into the lightbox, and share one sideways-scrolling row for adjacent images
  so a set reads as a set.

- Remove the repository-owned final-agent and SearXNG demos together with their
  root commands, build provenance, verification, CI, and documentation wiring.

- Configure native Slack message unfurls.

## 0.20.10 — Activity log redesign (2026-08-30)

- Rebuild the activity log around a single row shape — glyph, name, summary,
  failure tag, duration, chevron — for single calls, `Read ×4` clusters,
  thoughts, and delegations alike, repairing what the 0.20.9 clustering hid.

## 0.20.9 — Conversation search and timeline (2026-08-30)

- Search every conversation's message text from the console sidebar, backed by
  a transactional full-text index that backfills existing stores, and cluster
  the activity timeline around the same read path.

- Keep Telegram reply history so responses preserve their native reply
  context.

- Constrain the console's model effort choices to the levels each model
  actually supports.

## 0.20.8 — Conversation titles and model catalog (2026-08-28)

- Add agent-managed conversation titles to the web console.

- Show safe purpose descriptions on background process jobs.

- Upgrade the exact-pinned Pi AI catalog and TUI to 0.84.3, including GitHub
  Copilot support for Gemini 3.7 Flash and Grok 4.6, provider-required OAuth
  cancellation signals, and the current GPT-5.6 Terra pricing metadata. Keep
  Pi Agent Core at 0.83.0 because 0.84.3's replacement durable harness does not
  yet implement mono-agent's prompt, subscription, compaction, or abort paths.

## 0.20.7 — Slack upload encoding fix (2026-08-27)

- Send Slack external-upload metadata form-encoded so reply-file uploads
  succeed.

## 0.20.6 — Slack upload diagnostics (2026-08-27)

- Expose safe Slack reply-file upload diagnostics: name the failed
  external-upload phase with bounded, redacted error fields while keeping
  textual fallback behavior unchanged.

## 0.20.5 — Background jobs and memory repairs (2026-08-25)

- Let background jobs outlive the foreground timeout: derive their budget from
  the requested `timeout_ms` without the 120-second clamp, and report the
  granted budget back to the model.

- Make console MCP App cards reversible: a Hide/Show toggle replaces the
  terminal Close, degraded and never-loaded cards explain why and offer
  Reopen, and tall apps are no longer clipped.

- Repair memory capture and retention: state the BuJo length limit as its own
  rule, repair noncausal retained supersedes, and stop rejecting tool-less
  memory providers under private-state protection.

- Harden process supervision: reap sandboxed grandchildren as a group with
  escalation to SIGKILL, and keep background file proofs stable across
  reboot.

## 0.20.4 — Cron, failover, and AskUser fixes (2026-08-23)

- Quiet tool-history bookkeeping in rendered turns so successful persistence
  shows nothing and only a failed write names its error code, slim the
  context chip to the remaining percentage with the rest in its popover, and
  document background-job expectations alongside the capability.

- Fail over to the next configured model when a provider stream ends without
  a finish reason, instead of treating the run as terminal.

- Keep cron operator actions enabled after a config-view reload, and focus
  the cron dialog on open.

- Keep an answered AskUser card answered across re-renders and reloads.

## 0.20.3 — Subscription-backed web search (2026-08-17)

- Add an ordered WebSearch pipeline that tries a configured local SearXNG
  service first, a serialized Codex app-server turn authenticated by the
  existing ChatGPT subscription second, and keyless providers last.
- Preserve quoted phrases and `site:` constraints across every backend, and
  require domain and meaningful relevance before accepting a result set.
- Add typed backend/model configuration, environment overrides, doctor
  readiness checks, and a loopback-only Yahoo SearXNG companion configuration.

## 0.20.2 — Background wake delivery and context clarity (2026-08-16)

- Deliver completed background-process results as visible agent turns across
  Slack, Telegram, TUI/web, and WhatsApp, preserving adapter-specific routing,
  structured reply parts, durable retries, and exactly-once settlement.
- Normalize context-window accounting so persisted managed-tool history and ACP
  usage no longer inflate the remaining-context meter.
- Clarify Web Console model controls by naming inherited choices `Default` and
  showing the resolved default effort when it is known.

## 0.20.1 — Trusted-host ProcessJobs compatibility (2026-08-16)

- Add the explicit `processJobs.unsafeAllowUnprotectedState` compatibility
  posture for trusted Pi-native hosts that intentionally run with
  `sandbox.mode: "off"`, while keeping the default ProcessJobs state boundary
  fail-closed and preserving provider-zero recovery failures.

## 0.20.0 — Background jobs, rich replies, and session tool history (2026-08-16)

### ACP client interoperability

- The mono-agent ACP bridge now accepts standard client filesystem and terminal
  capability advertisements without delegating agent-owned execution, treats
  client working directories as advisory, and supports durable source-bound
  `session/resume` across bridge and source restarts. Session authorizations are
  owner-only and are revoked by `restart --clear-sessions`.

### Slack mention preservation

- Slack now preserves one authenticated readable self-mention marker in the
  current model-visible turn when `slack.stripMentionText` is unset. Explicit
  `true` retains legacy full stripping and explicit `false` retains raw mention
  forms; command recognition, bare mentions, attachments, live input, routing,
  and preceding thread context keep their established paths.
- Migration: configurations that supplied only `botUserIds` previously enabled
  stripping implicitly. Set `stripMentionText: true` to retain that output;
  omission now selects readable-marker preservation.

### Cron operator controls

- Added an opt-in, authenticated cron control console with confirmed run-now
  and runtime enable/disable actions, durable audit/idempotency state, and
  bounded run history and detail views.
- Cron configuration now fails closed above 64 merged jobs or when an
  operator-visible id, expression, timezone, or conversation id exceeds its
  documented UTF-8 byte limit.

### Session tool history

- Added durable, bounded managed-tool lifecycle persistence plus the read-only,
  request-scoped `SessionHistory` search/get surface for completed prior calls
  in the current logical session.
- Managed `tool_use` / `tool_result` stream blocks intentionally gain
  host-authored `history` metadata with opaque record identity, persistence,
  bounds, and terminal state; provider-authored lookalikes remain untrusted and
  are removed.
- A configured app intentionally keeps the canonical managed-tool sidecar and
  `SessionHistory` capability when a programmatic caller supplies a custom
  message-history store. The custom store remains the sole owner of messages;
  the sidecar remains a separate lifecycle contract.
- Lazy writer acquisition keeps one bounded restart-handoff attempt, then
  fails fast for already-started turns and new turns during a progressive
  30-second-to-5-minute cooldown. A later probe or serialized explicit reset
  re-arms acquisition; closed/dead cached handles are retired before the
  recovered handle is shared.
  Reset and retention clear only incidents whose durable identity becomes
  unretryable. A delayed real result safely supersedes a finalization/recovery
  result for the same call without creating a permanent conflict.
- Model-visible `RunHistory` projections now sanitize ordinary filesystem spans
  in place to bounded `[host-path]` forms while continuing to omit credentials,
  private run-artifact content, and raw host roots.

### Rich replies and MCP Apps

- Added bounded rich reply parts. `PublishReplyFile` copies a generated
  workspace file into owner-private artifact storage and returns an opaque,
  integrity-bound attachment reference; Pi-native MCP tools can also publish
  MCP Apps using the 2026-01-26 or 2025-11-21 protocol revision. One shared
  20-part budget applies per run.
- Slack now delivers reply files through its external upload flow and Telegram
  sends them as native documents. Confirmed uploads are destination-bound and
  deduplicated; failed uploads keep a concise human-readable fallback without
  exposing private paths or capability URLs. OpenAI-compatible, webhook, A2A,
  and cron/verbatim responses remain unchanged when they cannot represent a
  rich part.
- The web console persists message-bound attachment and MCP App references,
  serves integrity-checked downloads, and hosts apps in a nonce-bound
  double-frame sandbox. Remote CSP origins are denied unless the host explicitly
  allowlists them, server resource origins never become script origins, bridge
  actions use bounded confirmation previews, and arbitrary resource reads are
  denied.
- Reply/App publication now stages outside the live namespace and commits with
  one directory rename. Terminal failure/cancellation removes unpublished run
  state; stale staging cleanup cannot collect an active publication. Retained
  MCP connections are LRU/idle bounded and closed on eviction, bridge requests
  are rate-limited, and per-app audit logs rotate within fixed bounds.
- Publication refuses host-private roots even when they sit inside the
  workspace. Reply files, MCP App payloads, and the independently admitted MCP
  audit reserve stay within one 256 MiB aggregate storage ceiling. When the
  model-fillable publication budget is full, only the new rich part fails
  safely and retained content is not evicted.
- MCP App audit admission inventories each artifact root once per lifecycle,
  maintains exact gated byte accounting thereafter, reclaims rotated history
  before inactive owners' active files, and never reclaims a live or protected
  active confirmation. Poisoned foreign owners use bounded conservative
  accounting and remain quarantined for the process lifetime; recovery requires
  a process restart and fresh root inventory. They cannot redirect reclamation
  through a symlink or replacement owner.
  Audit mutations revalidate the root, parent, and singly linked file identities
  immediately before use. Tool calls reserve confirmation and completion bytes
  before execution; model-filled
  values never enter audit records, and a real unrecorded post-tool completion
  remains the non-retryable `app_audit_incomplete` outcome through operator and
  web transport.

### Operator compatibility

- Kept producer NDJSON frames bounded while restoring the web consumer's legacy
  8 MiB ceiling, so a new console can still read larger frames from an older
  agent. Reply downloads explicitly advertise `Accept-Ranges: none`.

### Background process jobs

- Added opt-in Pi-native background execution to the existing `Exec` and `Bash`
  tools. The host owns queued and running process groups, persists bounded output,
  and wakes the exact originating Slack thread, Telegram chat, or web-console
  conversation after completion.
- Restart recovery, cancellation, timeouts, retention, lifecycle cards, operator
  commands, and exact-origin delivery are durable and bounded. Non-Pi provider
  routes fail closed while private process state is present.
- A monotonic owner-private root registry retains every initialized process-job
  state root across disablement, config changes, and restarts. Interrupted
  registry publication recovers before request-time inspection or mutation.

### Portable memory bundles

- Added `mono-agent memory export` and two-phase `memory import prepare` / `apply`
  for owner-private, integrity-checked backups, machine migration, and seeding one
  agent from another without copying provider-specific derived indexes.
- Imports revalidate the source bundle and merge plan, create an fsync-verified
  backup, preserve canonical ids and provenance, and rebuild embeddings under the
  destination agent's configured provider.

### Runtime and delivery reliability

- `WebSearch` now reports an unavailable or blocked backend as a tool failure;
  `No results.` is reserved for a successful search with a genuine empty set.
- Recorded `AskUser` answers are visible across Slack, Telegram, and the web
  console. Slack socket callbacks are deduplicated and triggering bot mentions
  remain readable without changing routing.
- Direct Codex sandbox configuration can explicitly allow network access, A2A
  preserves in-doubt admissions through shutdown, and managed web/launchd log
  checks remain bounded without mutating state for informational CLI commands.

### Release coordination

- All 22 catalog-publishable packages move together to 0.20.0. Keep every
  `@mono-agent/*` package and `create-mono-agent` on the same exact version.

## 0.19.1 — Web Push delivery fix (2026-08-13)

### Web Push reliability

- Fixed Web Push delivery on supported Node releases by honoring the
  all-address DNS lookup callback contract while still pinning each request to
  one previously validated public address.

### Release coordination

- All 22 catalog-publishable packages move together to 0.19.1. Keep every
  `@mono-agent/*` package and `create-mono-agent` on the same exact version.

## 0.19.0 — Web Push, console discovery, and host themes (2026-08-13)

### Reliable Web Push

- The web console now delivers standards-based Web Push notifications after
  the page is closed. A server-owned VAPID identity and SQLite outbox cover
  completed responses, input requests, terminal failures, cancellations,
  interruptions, and explicit test sends while keeping notification previews
  plain-text, redacted, and bounded.
- Foreground acknowledgements suppress redundant pushes for the console a user
  is actively viewing. Subscription repair, bounded retry, per-subscription
  circuit breaking, stale cleanup, and shutdown draining make delivery
  recoverable without creating a historical backlog.
- Push mutation APIs bind to the exact browser origin, public push endpoints
  must use HTTPS, and endpoint or key material is never returned by the API.
  The server and outbox remain self-hosted; browser delivery necessarily uses
  the browser vendor's push relay.

### Console discovery and identity

- Agents expose a bounded live skill registry to the console. The composer now
  autocompletes canonical `$skill-name` references and provides a searchable,
  keyboard-, pointer-, touch-, mobile-, and screen-reader-friendly skill
  browser that inserts a reference without sending the message.
- The web console shows its operating-system host name in the shell, browser
  title, and installable PWA identity. Managed consoles can select evergreen,
  ocean, plum, or terracotta with `mono-agent web --theme`, and retain the
  chosen theme across restarts.

### Read image normalization

- Built-in `Read` image results with an edge above 8,000 pixels are normalized
  before provider embedding. Resizing preserves aspect ratio, source files,
  safe existing bytes, image formats, and GIF/WebP animation; resized BMP
  input becomes PNG and undecodable images fail before an image block is made.

### Release coordination

- All 22 catalog-publishable packages move together to 0.19.0. Keep every
  `@mono-agent/*` package and `create-mono-agent` on the same exact version.

## 0.18.3 — Subagent web inheritance, ledger collapse, and transport causes (2026-08-12)

### Subagent web configuration

- Subagents now inherit the parent's `tools.web.search` and `tools.web.fetch`
  configuration. A child runs outside the harness and builds its own web
  controller, so with nothing threaded it received `searchConfig: undefined`
  and silently fell back to the keyless search backend — which rate-limits into
  a cooldown where every subsequent query fails in milliseconds.
- The failure was invisible from the parent, which kept using its configured
  backend normally. In one run the parent completed 40 searches on a loopback
  SearXNG endpoint with no errors while all 33 subagent searches failed on
  DuckDuckGo/Startpage, and two subagents spent 150+ tool calls each exhausting
  their whole time budget without returning anything.
- Browser rendering (`tools.web.fetch`) is inherited by the same path, so a
  child no longer loses `render: "auto"` and fall back to static-only
  extraction on client-rendered pages.

### Provider transport diagnostics

- Opaque provider transport failures now name their real reason. Node's fetch
  reports a cut response body as the single word `terminated`, keeping the
  actual cause (`UND_ERR_BODY_TIMEOUT`, `ECONNRESET`, `other side closed`) only
  on `error.cause` — which pi-agent-core discards before any runtime code sees
  the Error. Such a run failed, retried, and exhausted its fallback chain with
  no way to tell a stalled stream from a dropped socket.
- The pi bridge now resolves the underlying code from the error's own cause
  chain where the object survives, and otherwise from a bounded
  `undici:request:error` diagnostics-channel probe. Messages become
  `terminated (UND_ERR_BODY_TIMEOUT)`; correlated (rather than exact) matches
  are labelled as such, and a window holding conflicting codes reports nothing
  instead of guessing. Only contentless messages are annotated — descriptive
  provider errors are left alone.
- Run diagnostics gain `provider_transport_error_code` and
  `provider_transport_error_source` when a cause was recovered. Failure
  classification and retry subkinds are unchanged.

### Chat ledger subagent groups

- A subagent group in the Telegram/Slack activity ledger now collapses as soon
  as that subagent reaches a terminal state: its child tool lines are removed
  while the header keeps the total tool count and duration. Subagents that are
  still running stay expanded, so one finished delegation no longer buries the
  live ones.
- A settled row may carry one optional secret-redacted `Result` or `Reason`
  line, normalized to a single line and capped at 120 Unicode code points. A
  lifecycle completion can collapse the group first and a later parent `Agent`
  completion may enrich it, but a terminal group is never re-expanded.

### Release coordination

- All 22 catalog-publishable packages move together to 0.18.3. Keep every
  `@mono-agent/*` package and `create-mono-agent` on the same exact version.

## 0.18.2 — Provider-native subagent visibility and isolation (2026-08-03)

### Native subagents

- Claude SDK and Claude Code CLI runs now normalize live native child events
  into one `subagent_activity` contract. Child prose, tools, usage, and
  structured output stay out of the parent answer while the harness, TUI, and
  web console can render the complete nested lifecycle.
- Claude SDK filesystem settings remain disabled by default. Hosts can opt into
  trusted user, project, or local settings with `settingSources`; the CLI keeps
  its native discovery behavior. The live normalizer handles delayed task
  identities, background completion, concurrent launches, and unfinished
  tools without transcript-file replay.
- Codex app-server collaboration remains provider-owned. The runtime observes
  nested child threads, isolates them from the root turn, binds configured MCP
  approvals to the active child turn, and fails stale retained-session
  callbacks closed. Caller-defined Codex teammate profiles are rejected as a
  capability mismatch; `codexLoadProjectDocs` separately enables repository
  instructions for Codex and its native agents.
- The built-in Pi `general-purpose` helper now intersects its read-only default
  tools with the host's inline allowlist and fails closed when that intersection
  is empty. Explicit configured profiles keep their authored contracts.

### Routing and public contracts

- `@mono-agent/runtime-adapter` exports the exact native-subagent identity,
  phase, event, and type-guard contract used by every consumer.
- Router attempt resolvers may return the narrow `policyOptions` bag to project
  `allowedTools`, `disallowedTools`, and `permissionMode` for the provider
  actually attempted without replacing other protected request fields.

### Release coordination

- All 22 catalog-publishable packages move together to 0.18.2. Keep every
  `@mono-agent/*` package and `create-mono-agent` on the same exact version.

## 0.18.1 — ACP handle confidentiality and lifecycle hardening (2026-08-02)

### Agent Client Protocol

- ACP provider-session ids and pagination cursors are now confidential,
  authenticated v2 handles. Hosts supply one persistent 32-byte binary key;
  the runtime encrypts raw remote values, binds every token to its profile and
  kind, and rejects missing-key, legacy-v1, tampered, wrong-key, cross-profile,
  and cross-kind values before profile resolution or process launch.
- ACP SDK payload-bearing diagnostics are guarded only while an owned ACP
  transport processes input. Malformed or hostile notifications can no longer
  copy form responses or URL credentials into process-wide console output, and
  concurrent non-ACP console behavior remains unchanged.
- `@mono-agent/runtime-adapter` now exposes the ACP handle key on its host and
  run contracts, and requires it for session list/delete controls. Key material
  is defensively snapshotted across asynchronous callbacks and derived cipher
  keys are cleared after construction.

### Release coordination

- All 22 catalog-publishable packages move together to 0.18.1. Keep every
  `@mono-agent/*` package and `create-mono-agent` on the same exact version.

## 0.18.0 — ACP clients and mono-agent exposure (2026-08-02)

### Agent Client Protocol

- `@mono-agent/agent-runtime` adds a product-neutral ACP v1 stdio client and a
  sixth runtime bridge. Hosts resolve `acp:<profile-id>` references into exact
  argv, environment, ownership, capability, session, and process policies; the
  runtime handles initialize, new/load/resume, prompt updates, semantic
  cancellation, permissions, elicitation, authentication, logout, and session
  management without persisting host interaction values.
- `@mono-agent/runtime-adapter` exposes the same ACP connection, management,
  profile-id, and provider-session helpers through its supported facade.
- `mono-agent bridge acp --discover` returns sanitized, versioned descriptors
  for installed agents, and `mono-agent bridge acp --source-id <id>` exposes a
  selected running instance as an ACP v1 core-session bridge. It supports text
  and resource-link input, updates, cancellation, and form elicitation while
  keeping configuration, workspace, MCP, tools, and credentials agent-owned.
  Client-supplied MCP servers, client filesystem/terminal methods, media
  attachments, and additional directories remain explicitly unsupported.

### Release reliability

- The `create-mono-agent --help` delegator now maps to the supported init help
  command, so the published-CLI release smoke tests the actual bin symlink and
  exits successfully.
- All 22 catalog-publishable packages move together to 0.18.0. Keep every
  `@mono-agent/*` package and `create-mono-agent` on the same exact version.

### Subagents: the `Agent` tool

- The main agent can now deploy independent subagents on the pi runtime. `Agent`
  takes `{prompt, name?, description?}`, resolves `name` against
  `subagents.definitions[]` or falls back to a read-only general-purpose
  researcher, and returns the subagent's final answer plus a compact
  per-tool-call activity log capped at roughly 24KB.
- Requires BOTH `subagents.enabled: true` and `Agent` in `tools.allowedTools`;
  `mono-agent validate` warns when only one half is set.
- Every subagent tool call streams live to the TUI and web console as
  `<profile>▸<tool>`, bracketed by the subagent's own start/finish rows. Ids
  are namespaced per subagent so concurrent helpers running the same tool stay
  distinct. No wire-schema change and no TUI/web changes were needed.
- `maxConcurrent` (default 5) bounds simultaneous subagents; `maxPerTurn`
  (default 20) bounds the total per turn and is the real runaway guard. Each
  subagent gets `maxTurns` (100) and `timeoutMs` (5 min), and its timeout starts
  only once it begins rather than while queued.
- Subagents are read-only unless a profile enumerates more, never receive
  `Agent`/`AskUser`/channel-send tools, get no MCP servers unless named, inherit
  the sandbox without being able to widen it, and cannot spawn subagents.
  A profile without a `model` inherits the parent's configured route, so
  subagents get the fallback chain and same-model retries too.


### Same-model retries before failover

- A fallback route can now retry itself before the chain advances.
  `runtime.retry.primaryAttempts` (default `2`) sets the total attempts on
  `runtime.model` including the first, and each `runtime.fallbacks[]` entry
  takes an optional `attempts` (omitted = single shot). `runtime.retry.backoffMs`
  doubles per retry, capped by `runtime.retry.maxBackoffMs`. Set
  `primaryAttempts: 1` to restore the previous single-shot behavior.
- Retries fire only for transient provider failures — overloaded, rate-limited,
  timeout, network, 5xx, and terminated streams. `context_limit` and
  `provider_auth` still advance immediately, because a second identical request
  against the same window or the same credentials cannot succeed. Cancellation
  and mid-turn sandbox/safety failures never retry.
- Agents with no configured backups now get a retry-only single-entry chain, so
  the primary-retry default applies to them too.
- A retry drops the route's provider session (the failed attempt already
  appended to it), emits the new `provider_status` kind `retry_started` rather
  than a failover event, and appends its own `failoverHistory` entry carrying
  `retryIndex` with its own request id and failure subkind.
- The router retry is a whole-turn retry layered outside each bridge's transport
  retries. On a `pi` primary the defaults allow up to six provider stream starts
  (2 router attempts x 3 pi stream tries); lower
  `providers.piNative.piMaxRetries` when raising `primaryAttempts`.
- `mono.agent.failover.count` now counts failed provider attempts rather than
  route transitions, so a primary-then-fallback run reports `2` where it
  previously reported `1`.

### Fixes

- `provider_status.from` / `.to` are populated again. The router emitted model
  references as objects while the responder read them as strings, so both fields
  were silently dropped and the TUI rendered `failover ? -> ?`.

## 0.17.1 — Pi authentication fallback recovery (2026-08-02)

### Runtime routing

- Pi's `Provider is not configured: <provider>` error is classified as
  `provider_auth` when credential resolution returns no usable credential.
  Router chains now advance to their next provider instead of stopping on a
  non-retryable `provider_unavailable` result.
- The regression guard exercises the real Pi `openai-codex` harness path with a
  null credential resolver, in addition to the shared failure classifier.

### Safety and compatibility

- The new signature is narrow and remains non-retryable on the same route;
  only configured fallback entries may run next.
- All catalog-publishable packages move together to 0.17.1. Keep every
  `@mono-agent/*` package and `create-mono-agent` on the same exact version.

## 0.17.0 — ACP bridge and activity consolidation (2026-08-02)

### ACP bridge

- Add an ACP bridge for managed instances, omitting unsupported tool
  environments.

### Console activity

- Fold a finished turn into one activity log that a console thread can
  resume, render a subagent delegation as a folded tree, stop re-slicing a
  turn's answer across the prose before it, and make shell tool previews say
  something.
- Unbreak console prose, fit the tree on a phone, and own subagent cost.

### Memory and Slack

- Offer known entity ids back to capture extraction.
- Choose Slack's message boundaries instead of letting Slack split them, use
  query transport for read methods, tell the agent which surface it is
  talking in, and stop two Slack threads from sharing one run.

## 0.16.0 — Subagent skills and Slack context (2026-07-30)

- Let subagents inherit the parent skill index.
- Send the surrounding Slack conversation as turn context and resolve real
  speaker names for inbound turns.
- Surface provider failover to whoever is watching the run, and settle a
  subagent header when its launch was rejected.

## 0.15.4 — Same-model retries and the Agent tool (2026-07-29)

### Same-model retries before failover

- A fallback route can now retry itself before the chain advances.
  `runtime.retry.primaryAttempts` (default `2`) sets the total attempts on
  `runtime.model` including the first, and each `runtime.fallbacks[]` entry
  takes an optional `attempts` (omitted = single shot). `runtime.retry.backoffMs`
  doubles per retry, capped by `runtime.retry.maxBackoffMs`. Set
  `primaryAttempts: 1` to restore the previous single-shot behavior.
- Retries fire only for transient provider failures — overloaded, rate-limited,
  timeout, network, 5xx, and terminated streams. `context_limit` and
  `provider_auth` still advance immediately, because a second identical request
  against the same window or the same credentials cannot succeed. Cancellation
  and mid-turn sandbox/safety failures never retry.
- Agents with no configured backups now get a retry-only single-entry chain, so
  the primary-retry default applies to them too.
- A retry drops the route's provider session (the failed attempt already
  appended to it), emits the new `provider_status` kind `retry_started` rather
  than a failover event, and appends its own `failoverHistory` entry carrying
  `retryIndex` with its own request id and failure subkind.
- The router retry is a whole-turn retry layered outside each bridge's transport
  retries. On a `pi` primary the defaults allow up to six provider stream starts
  (2 router attempts x 3 pi stream tries); lower
  `providers.piNative.piMaxRetries` when raising `primaryAttempts`.
- `mono.agent.failover.count` now counts failed provider attempts rather than
  route transitions, so a primary-then-fallback run reports `2` where it
  previously reported `1`.

### Subagents: the `Agent` tool

- The main agent can now deploy independent subagents on the pi runtime. `Agent`
  takes `{prompt, name?, description?}`, resolves `name` against
  `subagents.definitions[]` or falls back to a read-only general-purpose
  researcher, and returns the subagent's final answer plus a compact
  per-tool-call activity log capped at roughly 24KB.
- Requires BOTH `subagents.enabled: true` and `Agent` in `tools.allowedTools`;
  `mono-agent validate` warns when only one half is set.
- Every subagent tool call streams live to the TUI and web console as
  `<profile>▸<tool>`, bracketed by the subagent's own start/finish rows. Ids
  are namespaced per subagent so concurrent helpers running the same tool stay
  distinct. No wire-schema change and no TUI/web changes were needed.
- `maxConcurrent` (default 5) bounds simultaneous subagents; `maxPerTurn`
  (default 20) bounds the total per turn and is the real runaway guard. Each
  subagent gets `maxTurns` (100) and `timeoutMs` (5 min), and its timeout starts
  only once it begins rather than while queued.
- Subagents are read-only unless a profile enumerates more, never receive
  `Agent`/`AskUser`/channel-send tools, get no MCP servers unless named, inherit
  the sandbox without being able to widen it, and cannot spawn subagents.
  A profile without a `model` inherits the parent's configured route, so
  subagents get the fallback chain and same-model retries too.

### Fixes

- `provider_status.from` / `.to` are populated again. The router emitted model
  references as objects while the responder read them as strings, so both fields
  were silently dropped and the TUI rendered `failover ? -> ?`.

### Research and attribution

- Add local-first web research tools, render GitHub-Flavored Markdown tables
  in the console, and bound browser socket identifiers.
- Render subagent activity grouped under its agent, author specialized
  subagents at call time with relativized tool paths, make the agent aware of
  who is speaking, treat a trailing NOTHING_TO_REPORT as silence, show the
  command in shell activity ledger lines, and surface Telegram taps that
  match no callback protocol.

## 0.15.3 — Configured Codex MCP approvals (2026-07-28)

### Direct Codex MCP calls

- Direct Codex now accepts its synthesized `mcp_tool_call` elicitation only
  when the server name matches a valid MCP server explicitly forwarded by the
  runtime. Plan-mode calls can therefore reach configured Worklab-style tools
  without aborting the turn.
- Unknown or inherited servers, invalid server definitions, genuine downstream
  MCP form/URL elicitations, unrelated app-server requests, and exact no-tool
  probes remain fail-closed.

### Safety and compatibility

- Documentation now makes the authorization boundary explicit: direct Codex
  `permissionMode: "plan"` constrains Codex-owned command and filesystem work,
  but does not sandbox side effects implemented by a declared MCP server.
- All 22 catalog-publishable packages move together to 0.15.3. Keep every
  `@mono-agent/*` package and `create-mono-agent` on the same exact version.

## 0.15.2 — Wildcard tool-policy compatibility (2026-07-28)

### Runtime policy discovery

- Built-in runtime bridges now report whether they project named tool policy or
  support only unrestricted tool access. Pi, Claude SDK, and Claude Code report
  `projected`; direct Codex and direct OpenCode report `allow_all_only`.
- Custom structural bridges may omit the capability, preserving compatibility
  while allowing hosts to reject unsupported routes before provider startup.

### Safety and compatibility

- Any `allowedTools` list containing `"*"` now has consistent allow-all
  semantics. Mixed forms such as `["*", "Read"]` work on direct Codex and
  OpenCode and no longer narrow Claude CLI projection by accident.
- Named-only allowlists, empty allowlists, and non-empty denylists remain
  fail-closed on providers that cannot project tool policy. The exact no-tool
  Codex readiness probe and `tools: "exact-allow-all"` telemetry token retain
  their existing contracts.
- All 22 catalog-publishable packages move together to 0.15.2. Keep every
  `@mono-agent/*` package and `create-mono-agent` on the same exact version.

## 0.15.1 — Provider interoperability and bounded teardown (2026-07-28)

### Runtime interoperability

- `@mono-agent/agent-runtime/ai` now owns the supported Pi model catalog,
  reasoning-level, and OAuth boundary. Consumers can remove direct Pi imports
  while the runtime keeps its Pi dependencies exact-pinned and returns isolated
  model and credential snapshots.
- Claude SDK tests can inject `RuntimeRunOptions.claudeAgentQuery` without
  package-level module mocks. Production calls still use the runtime-owned
  Claude Agent SDK, preserving its intentional separation from Pi's Anthropic
  SDK dependency.

### Reliability and compatibility

- Codex app-server runs now settle when the transport closes or aborts while a
  live-input iterator is pending. Throwing acknowledgement and rejection
  callbacks are isolated from the provider result and reported as bounded
  warnings.
- The inert `toolPayloadCompactionTriggerChars` and
  `toolPruneTriggerTokens` policy fields are removed. `ReadSkill` continues to
  return complete instructions by default; callers may opt into an explicit
  positive `maxChars` cap.
- All 22 catalog-publishable packages move together to 0.15.1. Keep every
  `@mono-agent/*` package and `create-mono-agent` on the same exact version.

## 0.15.0 — Live steering and precise runtime activity (2026-07-22)

### Highlights

- Plain-text follow-ups sent while an agent is working can now steer the active
  turn from Slack, Telegram, and the web console. The adapter-neutral live-input
  contract carries provider acknowledgement through Claude SDK, Codex
  app-server, and Pi runs, while unsupported providers and end-of-turn races
  queue the message as the next ordinary turn instead of losing it.
- The web console persists live follow-ups and their pending, applied, queued,
  or cancelled state in its owner-private SQLite store. Applied guidance is
  committed to canonical conversation history and memory, so reloads, restarts,
  and later turns preserve what changed the answer.
- Pi, Codex app-server, and OpenCode app-server now publish exact provider-native
  context measurements and normalized compaction lifecycles. The web console
  renders measured usage and one update-in-place compaction activity row without
  exposing provider summaries.

### Reliability and security

- The v1 closeout removes the retired `session-web` / live-relay vertical and
  other proven-dead compatibility APIs, narrows controller, lifecycle, doctor,
  memory, and Slack ownership boundaries, and makes config validation and the
  final CI verdict explicit.
- Runtime shutdown/backpressure, managed web logs, orphan cleanup, artifact
  credential scanning, dependency audits, and packed-package verification are
  now bounded and executable repository gates.
- Slack AskUser cards use unique Block Kit action identifiers, and long web
  conversation lists remain independently scrollable so the composer stays
  visible at desktop and mobile viewport sizes.

### Compatibility

- Existing Slack, Telegram, and web configurations require no migration for
  live steering. Attachments continue through the ordinary queued-turn path;
  each live follow-up is bounded to 8,000 characters.
- The retired `@mono-agent/session-web` package is no longer part of the
  publishable catalog. All 22 remaining catalog-publishable packages move
  together to 0.15.0; keep every `@mono-agent/*` package and
  `create-mono-agent` on the same exact version.

## 0.14.0 — Durable conversations and self-healing agents (2026-07-21)

### Highlights

- `AskUser` is now one adapter-neutral structured interaction across the web
  console, Slack, and Telegram. It supports one to five questions, described
  choices, custom replies, and multi-select forms while preserving the logical
  producer's history and targeting the physical channel conversation.
- Cron and webhook results can create dedicated, marked web-console
  conversations through the explicit `web:new` destination. Successful
  deliveries append durable agent history, preserve the selected thread, and
  use authenticated, idempotent loopback ingress.
- `RunHistory` now searches logical conversations across daily rollover
  buckets, with compact overviews, cursor-paged timelines, and guided follow-up
  calls that avoid recursive history payloads.

### Reliability and documentation

- Managed macOS LaunchAgents gain an authenticated self-healing controller that
  checks worker/runtime identity at login and every five minutes, stages safe
  replacements while the existing worker serves, retries failed recovery, and
  still respects an explicit stop.
- `@mono-agent/docs-mcp` now exposes the unified `mono_agent_docs` search/read
  tool with heading anchors, source offsets, offline link targets, and exact
  previous/next continuation actions over the version-matched corpus.
- The final-agent demo no longer imposes a positive turn cap by default;
  `runtime.maxTurns` remains available as an explicit opt-in. Package READMEs,
  generated API inventories, link checks, and website accessibility coverage
  have also been standardized across the publishable set.

### Compatibility

- The documentation MCP's former `search_mono_agent_docs` tool is replaced by
  `mono_agent_docs` and its v2 response schema; exact-version consumers should
  update the configured tool name with this release.
- The scheduled CLI compatibility spellings `restart --force`, `metrics`, and
  `audit-runs` are removed. Use `restart --clear-sessions`, `runs report`, and
  `runs audit --artifacts <path>` respectively. The unrelated `--force` flags
  on `install-skill` and `web reset` remain supported.
- All 23 catalog-publishable packages move together to 0.14.0. Keep every
  `@mono-agent/*` package and `create-mono-agent` on the same exact version.

## 0.13.0 — Native channel controls and safer operator workflows (2026-07-20)

### Highlights

- Slack and Telegram now provide native model and reasoning-effort selectors
  derived from the configured primary and fallback models. Slack supports both
  mention commands and workspace-registered `/<bot-username>-model` and
  `/<bot-username>-effort` commands, with DM-wide, channel-wide, and
  thread-local override scopes.
- Slack now matches Telegram's final-answer delivery: transient, redacted tool
  activity remains a separate progress message, the completed answer is posted
  as a fresh message, and the progress message is then removed best-effort.
- The new `@mono-agent/docs-mcp` companion provides version-matched semantic and
  exact-identifier search over the bundled mono-agent documentation.
- The always-on web console gains clearer agent navigation, response status,
  browser notifications, quoted-reply rendering, and the canonical `/gui`
  operator route.

### Reliability and security

- Managed runtime startup and restart readiness are faster and stricter, while
  Pi's SRT launch path enforces the configured all-network sandbox and preserves
  system DNS resolution.
- Runtime failover survives re-initialization against loopback MCP endpoints,
  indexed skills prefer the dedicated `ReadSkill` path, and Slack markdown/tool
  previews no longer expose internal sentinels or absolute paths.
- Telegram file delivery remains bound to the originating chat, and its
  interactive sessions retain durable reply history across control actions.

### Compatibility

- Slack slash commands require the bot `commands` scope plus registered
  `/<bot-username>-model` and `/<bot-username>-effort` commands. Socket Mode
  carries both command and menu payloads, so no public request URL is needed.
- The CLI now uses grouped help and uniform JSON/exit-code contracts; deprecated
  command shims and the legacy read-only `sessions` command have been removed.
- All 23 catalog-publishable packages, including the new
  `@mono-agent/docs-mcp`, move together to 0.13.0. Keep every
  `@mono-agent/*` package and `create-mono-agent` on the same exact version.

## 0.12.0 — Always-on web console and resilient agent sessions (2026-07-17)

### Highlights

- `mono-agent web start` installs an always-on assistant-ui browser console for
  every locally discovered agent. The service owns its conversations and
  in-flight turns, persists owner-private state and uploads, and keeps work
  running across browser reloads or disconnects.
- The Pi runtime adds the managed `NodeRepl` tool: a run-scoped JavaScript REPL
  with multiline input, top-level `await`, workspace package resolution, and
  the same native-sandbox boundary as `Bash`.

### Reliability

- Pi compaction now treats a still-overflowing context as `context_limit`,
  preserving typed failure evidence and allowing the configured fallback chain
  to recover instead of terminating as an unclassified provider error.
- TUI self-configuration remains attached to the same marked conversation
  after approvals, rejections, proposal-free turns, `done`, and `no changes`.
  Only an explicit exit leaves configuration mode, while successful changes
  restart the managed agent and reconnect to the proven fresh endpoint.

### Compatibility and security

- `mono-agent web` now owns the persistent chat console; the previous read-only
  run browser remains available as `mono-agent sessions`.
- The web console listens on `0.0.0.0:5050` by default for trusted LAN and
  Tailnet use and deliberately has no application login. Use `--loopback` when
  network peers must not have owner-equivalent access, and do not expose it to
  an untrusted or public network.
- `NodeRepl` joins the Pi bridge's managed allow-all tool set. Restrictive tool
  policies must name it explicitly when JavaScript evaluation is desired.
- All 22 catalog-publishable packages, including the new `@mono-agent/web`,
  move together to 0.12.0. Keep every `@mono-agent/*` package and
  `create-mono-agent` on the same exact version.

## 0.11.6 — Configurable A2A request bodies (2026-07-17)

### Added

- A2A providers can set `provider.maxRequestBytes` or
  `MONO_AGENT_A2A_MAX_REQUEST_BYTES` when authenticated task envelopes exceed
  the SDK's default request-body size.
- Configured JSON-RPC and REST routes authenticate before parsing and return
  protocol-shaped errors for oversized or malformed JSON bodies.

### Compatibility

- Omitting the setting preserves the A2A SDK default. Configured values must be
  integers from 1,024 through 100,000,000 bytes.
- All 21 catalog-publishable packages move together to 0.11.6. Keep every
  `@mono-agent/*` package and `create-mono-agent` on the same exact version.

## 0.11.5 — Transient tool activity without thought clutter (2026-07-17)

### Added

- Interactive Slack and Telegram replies now expose tool starts in one
  cumulative, redacted status message while the agent works. Adjacent duplicate
  calls are compacted, and the same message is replaced by the final answer.
- `showHints: false` remains the opt-out for these activity previews. Proactive
  deliveries do not create a ledger, and acknowledged cancellation removes a
  still-transient status message on a best-effort basis.

### Fixed

- Pi streams and the OpenAI-compatible API no longer synthesize messages such
  as `Running Bash...` into assistant reasoning. Structured tool events and
  genuine model thoughts remain available to their intended consumers.

### Compatibility

- Existing Slack and Telegram configurations require no changes. Preview text
  is bounded and redacted before delivery.
- All 21 catalog-publishable packages move together to 0.11.5. Keep every
  `@mono-agent/*` package and `create-mono-agent` on the same exact version.

## 0.11.4 — Hardened runtime operations and bounded state (2026-07-17)

### Highlights

- Webhooks now support static bearer authentication through `webhook.apiKey` /
  `MONO_AGENT_WEBHOOK_API_KEY`. Non-loopback binds require both explicit
  opt-in and a key, while endpoint-specific `maxRunMs` values can override the
  adapter watchdog.
- Managed macOS launchd instances now bound stdout and stderr automatically:
  active files plus three retained generations are capped at 5 MiB each and
  checked every five minutes. `validate` and `doctor` report the safely
  inspected inventory.
- Running observability artifacts checkpoint after 25 events or five seconds.
  Retention also sweeps orphaned atomic temporaries, exporter buffers are
  bounded, and sensitive exports can opt into high-confidence content-pattern
  secret redaction.
- Confirmed Slack and Telegram sends are appended to the destination
  conversation history, so later replies and cold replay include what the user
  actually received. TUI replay also renders recorded session boundaries.
- Slack's code-only `silent` delivery option is now explicit: both proactive
  sends and message streams accept the request, warn once that Slack cannot
  suppress bot-post notifications, and post with normal notification behavior.

### Reliability

- Durable A2A admissions publish atomically; continuation migration and
  rollback recovery are hardened; notification fallbacks are resolved and
  cancellation-bound per run rather than retained from process startup.
- Cold durable Pi resumes seed canonical history structurally only when a
  transcript must be recreated, avoiding duplicated or omitted turns.
  `restart --force` now removes both Pi transcripts and canonical active
  conversation history for a genuine fresh start.
- Memory maintenance now keeps read-only opens side-effect free, bounds replay
  guards and Supermemory completion fingerprints, normalizes proven embedding
  transport failures without swallowing programming errors, and retains at
  most three explicit-forget backups for 30 days while preserving active
  recovery state.
- OpenAI-compatible streaming caps serialized tool-result SSE frames at
  256 KiB and warns when sampling parameters are ignored. WhatsApp preserves
  FIFO handling per chat while allowing independent chats to progress
  concurrently.
- Release assurance now checks package-count drift, root workspace pins,
  exact known-compatible Pi dependency pins, explicit release-age policy,
  high-severity advisory dispositions, and isolated packed-consumer installs.

### Security

- Runtime-adapter sandbox injection is authoritative, and native Node launcher
  trust checks prevent caller overrides and unsafe launcher substitution.
- Network adapters recheck the actual resolved bind address; Pi OAuth stores
  refuse symlinked paths; managed-runtime provenance is bound to the verified
  dependency closure and rejects hardlinked runtime files.
- Session Web markdown rendering is hardened against adversarial fragments.
  Slack credential logging is redacted, and repository secret scanning now
  recognizes Telegram Bot API tokens, including token-bearing URLs.
- Shared owner-private publication, locking, replacement, and redaction
  primitives fail closed on FIFOs, link swaps, interrupted publication, and
  unsafe recovery races.

### Compatibility

- Existing loopback-only webhooks remain unauthenticated unless `apiKey` is
  configured. Existing non-loopback webhook deployments must add an API key;
  endpoint watchdog overrides are optional.
- Proven-dead compatibility exports were removed, including TUI cancellation
  aliases and `TUI_PACKAGE_VERSION`, Session Web's `listInstanceSessions`,
  Slack's redaction wrapper, Telegram's no-op `showThoughts`, unused
  wizard/readiness/runtime helpers, and legacy memory distillation,
  entity-extraction, vector-index, and recall-factory surfaces.
- The deprecated `recipes` command, `--recipe` init/validate alias, and CLI
  `--fallback-models <csv>` flag remain supported in 0.11.4 and are scheduled
  for removal in v2.0.0. JSON `runtime.fallbackModels`, the matching environment
  input, and legacy tool-policy aliases are not scheduled for removal.
- All 21 catalog-publishable packages move together to 0.11.4. Keep every
  `@mono-agent/*` package and `create-mono-agent` on the same exact version.

## 0.11.3 — Configurable Pi provider transport (2026-07-16)

### Added

- Adds a typed Pi-native transport preference with `auto`, `sse`, `websocket`,
  and `websocket-cached` modes through `providers.piNative.transport`,
  `MONO_AGENT_PI_TRANSPORT`, and the programmatic `piTransport` run option.
- Reports the normalized requested mode as
  `diagnostics.pi_transport_requested` on every Pi result path.

### Reliability

- Keeps an explicitly configured host transport authoritative over
  request-scoped runtime extensions while allowing an extension to choose the
  transport when the host leaves it unset.
- Preserves Pi's provider-specific compatibility and fallback behavior by
  defaulting to `auto`; providers without multiple transports ignore the
  preference.

### Compatibility

- Existing configurations require no changes. Set the new field only when a
  provider supports or requires an explicit transport.
- All 21 catalog-publishable packages move together to 0.11.3. Keep every
  `@mono-agent/*` package and `create-mono-agent` on the same exact version.

## 0.11.2 — Reliable native-notify continuations (2026-07-15)

### Fixed

- Preserves the logical cron or webhook conversation for durable history while
  binding continuation follow-ups to the host-resolved physical notification
  destination.
- Applies webhook notification precedence consistently: configured destination,
  deliverable request conversation, then a uniquely inferred fallback.
- Keeps physical reply destinations host-only and out of model-visible prompts.

### Compatibility

- No configuration changes are required. Existing explicit notification
  destinations continue to take precedence.
- All 21 catalog-publishable packages move together to 0.11.2. Keep every
  `@mono-agent/*` package and `create-mono-agent` on the same exact version.

## 0.11.1 — Release provenance and continuation documentation (2026-07-15)

### Fixed

- Reconciles the repository release history with the already-published 0.10.0
  and 0.11.0 package sets, preserving their original commits and tags.
- Clarifies that interactive continuation delivery synthesizes from the
  immutable origin snapshot prepared and bound by the originating run, rather
  than reconstructing context from mutable latest history.

### Compatibility

- Runtime behavior is unchanged from 0.11.0; this patch release carries the
  documentation correction and a complete, traceable lockstep release surface.
- All 21 catalog-publishable packages move together to 0.11.1. Keep every
  `@mono-agent/*` package and `create-mono-agent` on the same exact version.

## 0.11.0 — Durable conversation and continuation context (2026-07-14)

### Highlights

- Configured agents now keep the latest 64 messages for each exact conversation
  id in an owner-only, disk-backed history store. The bound is independent of
  `runtime.maxTurns`, and cold processes recover the history without requiring
  provider-session resume.
- Interactive continuation claims pin one immutable origin snapshot before the
  origin turn commits. The host closes and drains claim admission, prepares the
  bounded snapshot, finalizes its durable binding, activates the whole origin
  group only after successful commit, and abandons pending claims when the
  origin fails.
- Continuation synthesis consumes the pinned snapshot and preserves an explicit
  prior-day rollover bucket. It no longer depends on mutable latest history
  that can disappear on restart or be rebucketed after midnight.
- Missing, abandoned, legacy, or unreadable/corrupt origin snapshot blobs use
  one fixed zero-model response instead of an unbounded history-read retry
  loop. An invalid immutable binding HMAC is treated as state tampering and is
  dead-lettered without native delivery. Status exposes the origin-context
  state and the `origin_context_unavailable` completion kind.
- Per-record continuation state moves to v3 with content-addressed owner-only
  snapshot blobs, a 256 MiB aggregate blob quota, digest/HMAC binding,
  crash-recoverable group activation, stricter filesystem identity checks, and
  an old-reader rollback guard.
- Durable Pi resume is now coordinated by the canonical history record. Before
  a provider can mutate JSONL, history fsyncs a separate bounded dirty fence
  under a cross-process conversation lock without changing or pruning
  canonical history. A successful turn fsyncs the provider file and directory,
  atomically commits history with the clean epoch and transcript revision, then
  clears the fence. Processes compare that revision with their warm handle and
  cold-reopen every unconfirmed handle—even after a harness reload with an
  empty local map—so serialized A/B/A writers cannot branch from outdated
  process memory. Missing, legacy, fenced, host-only-appended, or
  unsynchronized state rotates a random provider epoch.
- Provider sessions are explicitly invalidated when any pre-history commit
  stage fails. Durable Pi invalidation waits for JSONL deletion and parent
  directory fsync, propagates cleanup failures, and blocks cold reopen while
  cleanup is in flight. History rotation and retention also retire every exact
  cold/live provider id before it becomes unreachable; dirty fences double as
  crash-recovery retirement journals, while a fence whose canonical revision
  proves the turn committed is cleared without deleting its valid transcript.

### Compatibility

- The configured app's default history changes from a process-local 12-message
  (or `2 * maxTurns`) window to a restart-durable 64-message window. Programs
  that inject `historyStore` retain their custom behavior. Default files live
  in the owner-only `history/` directory next to the configured artifact
  directory; each serialized message is capped at 64 KiB.
- The default history store is bounded across conversations as well: 256 MiB,
  10,000 conversations, and 365 days of inactivity. It stages and fsyncs a
  completed turn before the semantic commit, never evicts committed history on
  prepare/abort, and independently caps all live unpublished stages at 256 MiB
  by default (`maxStagedBytes` can tune the programmatic store). Dead or
  markerless stages are reclaimed immediately, including after an abort-cleanup
  failure. It prunes oldest inactive files only after publication and uses
  an owner-only fixed 16-shard cross-process lock table so separate
  channel/worker processes cannot lose same-conversation or root-retention
  updates or create unbounded lock files. Legacy per-conversation SQLite locks
  are honored without unlinking or creating new ones. Failed fresh turns leave
  a bounded crash fence rather than a counted history record, so they cannot
  evict successful conversations; inactive fences carry the exact provider id
  needed for fail-closed reclamation.
- Programmatic custom history stores that do not implement
  `beginProviderSessionTurn` and advertise fail-closed provider-session
  retirement keep ordinary process-local warm sessions, and the harness
  deliberately withholds `piSessionsRoot`: crash-safe durable provider resume
  requires both the history-owned epoch transaction and exact-id transcript
  retirement. Ordinary host-only history appends retire and rotate that epoch
  before a later model turn.
- Interactive origin snapshots retain at most 64 messages, 64 KiB of content
  per message, and 256 KiB total. If the completed origin turn cannot fit, the
  origin request fails before success is committed; older whole turns are
  evicted first under ordinary size pressure.
- Opening an existing v1/v2 continuation store migrates it idempotently and
  installs a guard that makes 0.10 and older runtimes fail closed. Do not remove
  the guard or point an older runtime at upgraded state; restore the complete
  pre-upgrade state directory for a runtime rollback.
- Legacy interactive records that lack an immutable snapshot cannot recreate
  past context retroactively. They remain idempotently recoverable and deliver
  the deterministic zero-model fallback.
- All 21 catalog-publishable packages move together to 0.11.0. Keep every
  `@mono-agent/*` package and `create-mono-agent` on the same exact version.

## 0.10.0 — Durable A2A lifecycle joins (2026-07-14)

### Highlights

- A2A consumers can now admit a logical dispatch with a mandatory stable
  `idempotencyKey` and receive a lifecycle handle containing the current
  authoritative projection, an independently abortable terminal observer, and
  an explicit cancellation operation.
- Terminal observation rejoins the original provider admission with the same
  canonical request. Stopping or timing out an observer does not cancel remote
  work, while explicit cancellation remains a separate, auditable authority.
- Terminal outcomes are discriminated as completed, failed, canceled,
  rejected, authentication-required, or input-required and retain the final
  response for bounded orchestration decisions.
- The top-level `dispatchA2AMessage` helper and exported lifecycle types make
  restart-safe broker reconciliation available without exposing provider
  internals.

### Compatibility

- Existing `sendA2AMessage`, streaming, and responder APIs are unchanged.
  Durable lifecycle callers should use `dispatchA2AMessage`; its
  `idempotencyKey` is required and is never generated implicitly.
- Observation `signal` and `timeoutMs` values govern only the local join. They
  never imply remote cancellation; call `cancel()` explicitly when cancellation
  is intended.
- All 21 catalog-publishable packages move together to 0.10.0. Keep every
  `@mono-agent/*` package and `create-mono-agent` on the same exact version.
- The 0.9.2 source preparation was not published to npm. Its reliability and
  maintenance changes, documented in the next section, ship publicly as part
  of 0.10.0.

## 0.9.2 — Reliable context, polling, provenance, and memory maintenance (2026-07-14)

### Highlights

- `ReadSkill` now loads a selected skill completely instead of silently
  truncating larger instruction files at the former 64 KiB boundary, while
  retaining the existing path and selection guards.
- Telegram long polling tolerates sustained transient network failures through
  a 90-second retry window. grammY's internal retry logger is disabled so raw
  Bot API URLs and credentials cannot bypass the framework's redaction layer.
- Runtime dependency provenance ignores only mutable
  `node_modules/.vite/vitest` result caches. Sibling `.vite` content, JavaScript,
  native addons, modes, and safe symlink targets remain attested.
- Operators can prepare a sealed, content-free explicit-ID memory-forget plan,
  apply it only while the agent is stopped, and restore from a full owner-only
  backup. Stale plans, unsafe paths, drift, tampering, and interrupted root
  swaps fail closed or recover automatically.

### Compatibility

- Existing agent configuration remains compatible; the reliability changes are
  active without new configuration.
- Memory forget is intentionally an offline maintenance operation. Stop the
  configured agent before apply or restore, and retain the generated backup
  until post-cleanup strict audit and live verification are complete.
- All 21 catalog-publishable packages move together to 0.9.2. Keep every
  `@mono-agent/*` package and `create-mono-agent` on the same exact version.

## 0.9.1 — Durable A2A dispatch admission (2026-07-14)

### Highlights

- A2A callers can attach a versioned `idempotencyKey` metadata extension after
  verifying that the remote Agent Card advertises durable support. Unsupported
  peers fail before a task is submitted.
- Providers fsync a payload-bound admission before invoking the responder.
  Same-process concurrent duplicates share one execution; a concurrent provider
  process loses the exclusive admission and fails closed as
  `idempotency_in_doubt`. Retained terminal tasks replay, and a changed request
  under the same key fails with a typed conflict.
- Immediate and blocking callers share the same admitted task while retaining
  their own response projection and history length. The provider persists an
  immediate acceptance and monitors it to a terminal task without treating
  response preferences as different work.
- A provider restart with an active receipt fails closed as
  `idempotency_in_doubt`; it never guesses that model work is safe to repeat.
  Expired results compact to permanent conflict tombstones, and bounded store
  capacity fails closed instead of evicting a live or previously bound key.
- Owner-only state, strict persisted-result validation, file and directory
  fsync, cross-process exclusive admission, and permanent key ownership close
  crash, expiry, and concurrent-provider replay races.

### Compatibility

- Durable A2A idempotency is opt-in. A config-loaded provider advertises it only
  when plugin `config.provider.idempotency.namespace` (or the equivalent
  full-root/env setting) is an explicit stable logical principal; `stateDir`,
  retention, and maximum records remain configurable.
- Direct consumers may pass `idempotencyKey`. Programmatic responder bridges
  may supply `idempotencyKeyForRequest`; neither path invents a random identity.
- The contract is at-most-once and fail-closed across ambiguous failure, not a
  claim of exactly-once execution across an unknowable process/network crash.
- All 21 catalog-publishable packages move together to 0.9.1. Keep every
  `@mono-agent/*` package and `create-mono-agent` on the same exact version.

## 0.9.0 — Durable origin-bound continuations (2026-07-14)

### Highlights

- Long-running tool work can claim a host-owned continuation before dispatch,
  return the interactive turn promptly, and later bind the durable result to the
  exact originating conversation without exposing channel routes or credentials
  to the model, A2A payloads, or result contracts.
- Continuation synthesis is isolated, tool-disabled, and at most once. Its
  output is persisted before delivery, so restart-safe native-channel retries
  reuse the same synthesis instead of running the model again.
- Reply, actionable-notification, silent, and capture modes support interactive
  and detached work. Status, retry, cancel, and delivery-unknown resolution give
  operators a durable control surface for recovery and auditing.
- Configured loopback MCP servers receive short-lived opaque claim capabilities;
  spoofed or remote claim transports are rejected. Pi tool failures now retain
  their error status through runtime bridging and telemetry.
- Bounded concurrent workers, active-record admission limits, operation
  timeouts, and keyset-paginated operator reads prevent one hung provider or
  abusive claim origin from stalling or exhausting the continuation service.
- Multi-message native delivery requires every chunk to succeed. Partial sends
  become delivery-unknown, and operator-confirmed sends use a history-only
  commit so reconciliation can never repost the answer.

### Compatibility

- All 21 catalog-publishable packages move together to 0.9.0. Keep every
  `@mono-agent/*` package and `create-mono-agent` on the same exact version.
- Durable continuations are opt-in. Existing agents keep their current turn and
  delivery behavior until a continuation service and eligible MCP servers or
  detached routes are explicitly configured.

### Upgrade

- Upgrading managed SRT from 0.8 or earlier is an offline transition. Stop
  every old background and foreground mono-agent process for the OS user, and
  wait for old `mono-agent init` and `mono-agent sandbox setup` commands to
  exit, before installing 0.9. Keep them stopped through the first 0.9 sandbox
  setup. Older versions do not honor 0.9's permanent OS-level install guard,
  so mixed-version setup or repair is unsafe.

## 0.8.0 — Durable operations and direct access (2026-07-13)

This is the first public npm release containing the Product v1 source line. The
0.7.0 source tag remains an immutable milestone but was not published to npm.

### Highlights

- Completed turns are durably admitted before success is reported. BuJo capture
  now has fsynced intake, restart-safe retries and dead letters, strict output
  contracts, exact replay adoption, and health-visible reconciliation.
- Strict memory audit now verifies managed generations, canonical graph and
  SQLite parity, vector coverage, intake/outbox state, stale runtime artifacts,
  and legacy timestamp adoption without silently accepting partial state.
- `/cancel` emits one terminal acknowledgement across Telegram, Slack, and
  WhatsApp, stays out of model/history/memory processing, and records user
  cancellation without degrading fleet health.
- Session Web and the OpenAI-compatible API support authenticated direct LAN and
  Tailscale access. Tailscale Serve remains optional for HTTPS and full PWA
  installation behavior.
- Blocking asks retain their history; completed prior runs can be inspected
  through a conversation-scoped, read-only tool; request-scoped MCP delivery no
  longer leaks tools between concurrent turns.
- Per-turn effort keywords, native voice transcription, safer Telegram logging,
  cron de-duplication, and loaded-build provenance improve day-to-day operation.
- Lockstep publication now binds immutable tarballs to a clean exact tag and
  verified build provenance, stages and integrity-checks the complete package
  set before promotion, and smoke-tests all three public CLI entry paths.

### Compatibility

- Node.js **22.19.0 or newer** is required. This is a new requirement for public
  npm users upgrading from 0.6.2; it was already the floor for the unpublished
  0.7.0 source milestone.
- All 21 catalog-publishable packages move together to 0.8.0. Do not mix
  `@mono-agent/*` or `create-mono-agent` versions.
- BuJo entity writes now replace the complete canonical record. Integrations
  that call the low-level `upsertEntity` API must provide every field they want
  retained instead of relying on omitted fields from an older record.
- `AgentHarnessResponse.metadata.summary` no longer exposes `systemPrompt` and
  is typed as `ExternalRunSummary`. Private recorder artifacts still retain the
  prompt for local inspection, but channel/programmatic callers must not depend
  on receiving it from the harness response.

### Upgrade

Users on 0.6.2 can upgrade directly to 0.8.0; no public 0.7.0 package is
required. Follow the
[product-v1 cutover checklist](./docs/memory/validation-and-cli.md#enable-v1-on-an-existing-agent)
and run `mono-agent memory audit --strict --json` after upgrading a built-in
memory agent.

## 0.7.0 — Product v1 (2026-07-11)

Product v1 is the 0.7.0 source/tag milestone; it is a product milestone, not an
npm major-version claim. This exact version was not published to npm; its
content is included in the 0.8.0 public release.

### Highlights

- A new agent remains config-first: scaffold one folder, then continue in the
  local configuration conversation with the bundled `mono-agent-configure` and
  `mono-agent-memory` skills.
- `MemoryRecall` is enabled by default. Lite, Journal, and BuJo now have strict
  tiers, bounded/background work, metadata-only health, measurable graph recall,
  and side-by-side rebuild/rollback generations with integrity-qualified immutable
  snapshots.
- Supermemory is an external plugin (`@mono-agent/memory-supermemory`) rather
  than bundled core behavior.
- Active conversation history wins over durable memory for questions about the
  immediately preceding message.
- App-owned Slack, Telegram, file/button, and blocking `AskUser` tools work under
  enforced managed-SRT network policies without serializing proxy credentials or
  widening destination allowlists.

### Compatibility

- The minimum supported Node.js version is now **22.19.0** (previously Node.js 20). This aligns every published package with the Pi runtime already shipped in the `@mono-agent/agent-app` dependency graph. Upgrade Node before installing or updating mono-agent; Node 20 is no longer supported.

### Upgrade

Follow the [product-v1 cutover checklist](./docs/memory/validation-and-cli.md#enable-v1-on-an-existing-agent), including the built-in-memory versus Supermemory branch.
