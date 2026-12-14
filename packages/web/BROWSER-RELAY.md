# Shared Chrome browser relay

The console relays agents' Chrome DevTools Protocol (CDP) clients to tabs in
the user's own Chrome through the "mono-agent for Chrome" extension. Each
console conversation gets one tab group. This page is the contract between the
relay (`src/browser-relay/`), the extension, and agent-side wiring.

```text
agent CDP client (agent-browser)          console process                        Chrome
  ws://127.0.0.1:<ingress>/internal/   ->  BrowserRelay                       <-  mono-agent for Chrome
  v1/browser/<capability>/cdp              ConversationSession per thread         service worker WebSocket to
  (loopback ingress, turn-bound)           Target.* adapter, D4 pause, R6          ws://localhost:5050/api/v1/
                                                                                  browser/extension
```

## Extension socket

- Path: `GET /api/v1/browser/extension` on the public console port, as a
  WebSocket upgrade.
- Admission: a loopback peer, a loopback `Host` (`localhost`, `127.0.0.1` or
  `[::1]`), and an `Origin` that is exactly one of the allowed
  `chrome-extension://<id>` origins (the pinned id plus
  `MONO_AGENT_WEB_EXTENSION_IDS`). Anything else gets HTTP 403. Chrome runs on
  the console's own machine.
- One connection at a time. A newer connection replaces the older one, which is
  closed with code 4409.
- Frames are JSON text. Binary frames close the socket with code 4400.
- The relay pings every 20 s and closes a connection that missed one pong. The
  extension sends `ping` frames to keep its service worker alive; the relay
  answers each with `pong`.
- Frames from the extension may be up to 64 MiB (a full-page screenshot).

## Frames, protocol 1

Both sides ignore frame types they do not know. The protocol number changes
only for a breaking change.

Extension to relay:

| Frame | Meaning |
| --- | --- |
| `{ type: "hello", protocol: 1, extension: { version, platform?, features?, build?, layout? } }` | Must be the first frame, within 10 s. Another protocol gets an `error` frame and close code 4426. `platform` is `chrome.runtime.getPlatformInfo().os` when it is `mac`, `win`, `linux` or `cros` (the console shows "Chrome on Mac"); `features` lists optional abilities (`focus`, `probe`, `share`). `build` is the fingerprint compiled into the running worker (64 lowercase hex, see below); it describes the running code, unlike `version`, which Chrome reads from the folder's manifest, and it is metadata, never a grant. `layout` (only beside `build`) says where the worker's own script sits in its folder, from its compiled script URL: `flat` (`background.js` at the top: a build folder or the download) or `versioned` (`b/<build>/`, the stable folder's layout); never a path, and a hint for Settings' advice, not evidence of which folder Chrome loaded. Unknown platforms, features and layouts, a malformed `build`, and a `layout` without one, are ignored. A hello refused for its protocol is remembered for the status (`refused`) until a compatible extension connects. |
| `{ type: "ping" }` | Keep-alive; answered with `pong`. |
| `{ type: "session.opened", session }` | Answer to `session.open`: the session accepts CDP. |
| `{ type: "session.error", session, error: { message } }` | The session cannot be hosted. Waiting agent commands fail with the message. |
| `{ type: "session.closed", session, reason? }` | The user closed or ungrouped the conversation's group. A later command opens a new session. |
| `{ type: "cdp", session, message }` | A CDP response or event for that session. |
| `{ type: "takeover", session, targetId, active }` | The user is driving the tab (`active: true`, repeated while input continues) or handed it back (`active: false`). |
| `{ type: "handoff.resolve", session, handoffId, outcome }` | The user answered a `handoff` banner: `outcome` is `done` or `cancelled`. |
| `{ type: "probe.result", requestId, permissions, hostAccess }` | Answer to `probe` (feature `probe`): the API permissions Chrome granted (`chrome.permissions.getAll()`, at most 32 names; `null` when that call failed) and `hostAccess`: `all` when `<all_urls>` is granted, `some` when only some sites are, `none` when none are, `unknown` when Chrome failed to say. A failure is never reported as a missing grant. Read without opening a tab or attaching a debugger. |
| `{ type: "share.prepare", session, sourceId, requestId }` | Sent only after a `welcome` that names `share`: the user pressed Share in the side panel that shows conversation `session` of agent `sourceId`. The relay checks that the conversation exists under exactly that id, belongs to that agent, is unarchived and is an ordinary web conversation, then opens its session (`session.open`, `Target.setAutoAttach`) with no agent connected, and answers `share.ready`. `requestId` is 1 to 64 characters of `A-Z a-z 0-9 _ -`. |
| `{ type: "focus.result", session, requestId, ok, active?, windowFocused?, error? }` | Answer to `focus` (feature `focus`): `ok` when the tab is in the session's group and was activated; `active` and `windowFocused` are what Chrome reports right after. `error.code` is `tab_not_found` or `focus_failed`. |

Relay to extension:

| Frame | Meaning |
| --- | --- |
| `{ type: "welcome", protocol: 1, heartbeatMs: 20000, features? }` | Answer to `hello`. `features` lists optional relay abilities (`share`); an extension sends a feature's frames only to a relay that names it. |
| `{ type: "pong" }` | Answer to `ping`. |
| `{ type: "session.open", session, group: { title, color? } }` | Create or resume the conversation's group. `title` is `mono · <conversation title>`; `color` is a `chrome.tabGroups.Color` from the conversation's project, absent when the extension should pick the first free colour. |
| `{ type: "cdp", session, message }` | A CDP command for that session. |
| `{ type: "activity", session, targetId, kind, method, x?, y? }` | An agent command is about to act on the tab: `kind` is `input` or `navigation`, with the pointer position for mouse and touch input. Drives the overlay and the take-over detector. |
| `{ type: "handoff", session, handoffId, reason, targetId?, expiresAt }` | An agent needs the user (BrowserHandoff): show a banner with `reason` and Done / Cancel, on `targetId` when given (activate that tab), until `expiresAt`. Re-sent for every waiting request when the extension reconnects. |
| `{ type: "handoff.ended", session, handoffId, outcome }` | Remove the banner: answered here or in the console (`done`, `cancelled`), `timeout`, or `ended` (its turn ended or the agent stopped waiting). |
| `{ type: "session.ended", session, reason }` | The conversation was archived or deleted (`reason`): grey its group, keep the tabs, release their debuggers and forget the group (D2). Sent once per conversation; one that ended while the extension was away is reported on its next connection. |
| `{ type: "probe", requestId }` | Sent only to an extension that announced `probe`, when the user presses **Test connection** in Settings (`POST /api/v1/browser/test`, exact Origin). Belongs to no conversation. The relay waits 3 s, runs one at a time, and discards an answer from a connection that was replaced or lost meanwhile (409 `browser_extension_reconnected`). |
| `{ type: "focus", session, requestId, targetId }` | Sent only to an extension that announced `focus`: the user asked the console to show exactly this tab. Activate it and focus its window if it is in the session's group now; answer with `focus.result`. |
| `{ type: "share.ready", session, requestId, ok, error? }` | Answer to `share.prepare`: `ok` once the session is open, else `error.code` `thread_unavailable`, `open_failed` or `busy` (more than 16 waiting). Never sent on a newer extension connection. Nothing is grouped by the relay; the extension groups the tab only after this answer, and only after checking the tab again. |
| `{ type: "error", error: { code, message } }` | Sent before the relay closes the socket for a protocol violation. |

`session` is the console thread id (1 to 128 characters of `A-Z a-z 0-9 . _ : -`).

## CDP inside a session

A session behaves like Playwright's extension protocol 3: a browser that
contains only the conversation's tab group, with flat sessions.

- Browser-level `Target.setAutoAttach { autoAttach: true, flatten: true }` (the
  relay sends it once per session): answer `{}` and send
  `Target.attachedToTarget { sessionId, targetInfo, waitingForDebugger: false }`
  for every tab in the group, now and whenever one joins. Add the non-CDP
  field `tabOrigin: "agent"` for tabs the extension opened for an agent and
  `"user"` for tabs the user shared. A tab with an `openerId` inherits its
  opener's origin.
- `Target.detachedFromTarget { sessionId, targetId }` when a tab leaves the
  group, closes, or loses its debugger.
- `Target.createTarget { url, background? }`: open a tab in the group, announce
  it with `Target.attachedToTarget`, then answer `{ targetId }`.
- `Target.closeTarget { targetId }` and `Target.activateTarget { targetId }` for
  tabs in the group.
- A command with a `sessionId` goes to that tab's `chrome.debugger` session.
  Child sessions (iframes, workers) keep their own ids; their
  `Target.attachedToTarget` events arrive on the tab's session.
- Answer `Target.getTargetInfo` on a tab session with the tab's current info.
  `chrome.debugger` sends no `Target.targetInfoChanged`, so the relay asks
  before every listing.
- Refuse every other browser-level command.

## Agent endpoint

The app's [positive operator dispatch](../channel-operator/README.md) requires
**separate owner verification**. A new console grants nothing to legacy
requests, even from the owner. An old owner, missing route or failed
verification stops admission, never retries on v1. The schema-1 hint is
ignored by the new app. Upgrade both ends together.

Only a legacy manual positive [composer submission](./README.md#queued-browser-intent-schema-48)
can start this exchange. The console sends its fresh, single-use, random
32-byte `dispatchId` only to the verified operator, outside request metadata.
Neither an HTTP streaming response nor a queued receipt confirms binding.
The 15-second pre-bind deadline covers attachment preparation, operator and
owner calls and the agent's CLI probe. If the probe still needs cleanup,
that remains with the agent; the console fails the turn independently.

- `confirmWebBrowserTurn` sends `POST /internal/v2/browser/admission` to the
  private loopback ingress with the existing owner bearer. The body is
  `{ version: 1, sourceId, instance, threadId, turnId, userMessageId, mode,
  dispatchId, phase }`. The owner must match the immutable, live typed turn,
  current operator and connection generations and exact mode. A `claim`
  consumes the dispatch once; `bind` rechecks it after preparation before
  inference. The only success is `{ version: 1, status: "confirmed", mode,
  dispatchId, phase }` matching the request. This is the entire isolated
  exchange; it returns no endpoint or tab information.
- Shared only: between claim and bind, `createWebSharedBrowserClient` with
  `admission` uses `POST /internal/v2/browser/turns` with the same scope,
  replacing `phase` with an explicit `client` (`commands` or `tool`). Each
  mint must revalidate the claim and live Chrome generation. Each returns a
  distinct grant in the existing connected format. Normal socket, status,
  handoff and revoke paths remain unchanged. Revoke partial grants on failure
  and all grants when the owning turn ends. Never persist a dispatch or grant.

[Agent-started access](./README.md#agent-started-access) uses a separate
one-use owner exchange. The protected version-1 entry supports isolated
browsing and desktop control. Version 2 requires separate Chrome negotiation,
`browser: "choice"` and the live connection captured at Send.

- `confirmWebAgentEntry` sends `POST /internal/v2/browser/entry` with the owner
  bearer and the full scope (v1: `{ version: 1, sourceId, instance, entryId,
  browser?: "isolated", computer?: true, threadId, turnId, userMessageId }`;
  v2: the same fields with `version: 2` and required `browser: "choice"`)
  plus `phase` (and `capability` after `claim`). `claim` happens once per
  request; then, per capability, `activate`, `bind`, `use` before every
  action (the first included), or `abandon` when the host's own step failed or
  what it started is gone. Each must match the live owner turn and the current
  operator and connection generations. The only success is the exact
  matching confirmation with version, phase and entry ID. Version-2 browser
  steps after claim also carry and echo `mode: "shared" | "isolated"`.
  First use locks that mode. A refusal is final for that capability.
- Only between shared activation and bind, `POST /internal/v2/browser/entry/grant`
  takes the exact v2 scope, `capability: "browser"`, `mode: "shared"` and
  `client: "tool"`. One mint, no command grant or shell environment. The
  endpoint cannot be used before binding. Stop, Off, disconnection, replacement,
  timeout, failure or turn end revokes it and ends pending handoffs. No replay.

Shared capability use:

- `POST /internal/v1/browser/turns` is retired and refuses issuance even with
  an owner bearer. Manual grants are issued in order (`commands`, then `tool`),
  once each, as `{ status: "connected", endpoint, capability, group: { title } }`.
  Neither endpoint is usable until `bind` confirms both grants are live.
  Only a live human web turn in an ordinary conversation is eligible. Cron,
  webhook, scheduled wakes, process-job follow-ups and unarmed chat are not.
- Losing or replacing the extension connection revokes shared grants and
  invalidates queued shared intent. A restored connection needs a new send.
  Isolated mode has no Chrome grant and remains limited to consoles where
  the extension has connected since startup. Connection alone grants nothing.
- `endpoint` is `ws://127.0.0.1:<ingress port>/internal/v1/browser/<capability>/cdp`.
  Admission: loopback peer, exact `127.0.0.1:<port>` Host, no `Origin` header,
  a live capability. Otherwise HTTP 403 or 401. The endpoint is never on the
  public console port.
- `POST /internal/v1/browser/revoke` with the capability as bearer revokes it.
  Revocation, the turn ending, or the conversation being archived closes every
  socket opened with it, with code 4403. Reconnects are then refused with HTTP 401.
- Setting `AGENT_BROWSER_CDP=<endpoint>` and `AGENT_BROWSER_SESSION=<name>` is
  enough for an unchanged agent-browser CLI to drive the group.
- The agent's tools call two more ingress routes with the capability as bearer
  (never the ingress token):
  - `POST /internal/v1/browser/status` returns
    `{ connected, platform, group: { title }, tabs: [{ targetId, title, url, shared, userDriving, origin, active }], driver, handoff }`.
    `shared` means the user shared the tab and the agent has not selected it;
    `origin` is `agent` or `user`; `active` marks the tab this capability's
    own connections drove most recently (where its next command lands), never
    a tab another client of the conversation drove, and no tab before it has
    driven one. The listing waits at most 3 s for the extension, then answers
    with the tabs as the relay last knew them.
  - `POST /internal/v1/browser/handoff` with `{ reason, targetId? }` blocks
    until the user answers and returns `{ outcome }`: `done` or `cancelled`,
    `timeout` after 10 minutes, or `ended` when the turn ends or the caller
    disconnects. One request per conversation at a time
    (`browser_handoff_pending`). It needs Chrome connected
    (`shared_browser_unavailable`), and a `targetId` must be a tab in the group.
- The console answers a request with `POST /api/v1/browser/handoffs/:handoffId`
  and `{ outcome: "done" | "cancelled" }` (exact Origin; 404 once it stopped
  waiting). A request survives the extension disconnecting, so the console can
  still answer it.
- `@mono-agent/web` exports `createWebSharedBrowserClient(scope)` for all of
  this; `@mono-agent/app` uses it for owner web turns (see the app README).

## What the relay does

- Answers the browser-level surface agents expect and `chrome.debugger`
  refuses:
  - `Browser.getVersion`;
  - `Target.setDiscoverTargets`, which emits `Target.targetCreated` for listed tabs;
  - `Target.getTargets`;
  - `Target.attachToTarget` with `flatten: true`, which returns the tab's
    existing session and emits `Target.attachedToTarget`;
  - browser-level `Target.setAutoAttach` and `Target.detachFromTarget`
    (both no-ops);
  - `Target.getTargetInfo`.
- Remaps command ids, so several agent connections share one session.
- Buffers commands that arrive before the session is open.
- Refuses explicitly instead of forwarding:
  - other browser-level methods, such as `Browser.close`,
    `Browser.setDownloadBehavior` and `Target.createBrowserContext`;
  - browser-state methods on a tab: the cookie-writing and clear-data family,
    `Browser.*`, `SystemInfo.*`, and the permission methods.
- Chrome absent or disconnected mid-turn: every command, including in-flight
  ones, fails explicitly. Stop browsing and ask the user to reconnect.
  A different mode needs a separately authorized turn.
- User take-over (decision D4): while a tab is taken over, the relay fails
  agent `Input.*`, navigation (`Page.navigate`, `Page.reload`, history,
  `Page.close`, dialogs, file inputs) and `Target.closeTarget` on it until the
  user hands it back or 30 s pass without a new `takeover` frame. Reads such as
  snapshots, screenshots and `Runtime.evaluate` continue.
- Shared tabs never become the agent's active tab (risk R6).
  - agent-browser adopts every page announced by `Target.targetCreated`,
    `Target.attachedToTarget` or an unknown `Target.targetInfoChanged` as its
    active tab. The relay therefore announces nothing about a user-shared tab
    mid-connection.
  - It refuses the agent's next `Browser.getVersion` liveness probe, at the
    start of the next command, with "Shared Chrome tabs changed". agent-browser
    reconnects and lists targets again before running that command.
  - In the new listing, the tab the agent last worked on comes first (it is
    made active), then its other tabs, then shared tabs. The agent switches to
    a shared tab explicitly (`agent-browser tab <id>`), after which the tab
    counts as one of its own.
  - With no tab of its own, nothing is listed: the agent opens one, and the
    next command lists the shared tabs behind it.
  - Tab ids (`t1`, `t2`, …) are renumbered on every connection, including each
    new turn.
- Popups opened by an agent's page are announced at once, so the agent
  follows them, as Chrome does.

## The extension's side

`packages/web/extension` implements the protocol above. Choices the relay
relies on:

- **Sessions and tabs.** Each tab in a conversation's group is the flat CDP
  session `tab-<chrome tab id>`, announced with `Target.attachedToTarget` once
  the relay sent `Target.setAutoAttach`. Announcing does not attach
  `chrome.debugger`; the first command that needs the tab does, and the
  debugger detaches after 60 s without commands (D8). After any detach, the
  next command attaches again and first replays the agent's `*.enable`,
  `Target.setAutoAttach` and emulation commands, except a viewport the agent
  since cleared with `Emulation.clearDeviceMetricsOverride` or replaced or
  cleared with a deprecated `Page.*DeviceMetricsOverride` command (never
  replayed itself); commands that arrive meanwhile wait for the replay. The
  tab's child sessions are reported detached (R2). `Target.getTargetInfo` on
  a tab session is answered from `chrome.tabs` without attaching.
- **Origins.** A tab the user drags in is `tabOrigin: "user"` and names no
  opener. A tab Chrome adds to the group within a second of the agent's page
  opening it is `"agent"` and names its opener.
- **Groups.** The group is created with the first tab, titled and coloured
  from `session.open` (the first colour no other group uses when `color` is
  absent). It turns grey while the console is away and gets its colour back on
  `welcome`. After a browser restart, a stored conversation re-associates with
  the one group that has its exact title only when both sides are unique.
  Unknown tab provenance counts as user-shared, never agent-created. If a panel
  share cannot be confirmed or rolled back, the worker excludes that tab
  until it leaves the group. After Chrome restarts and ids change, such a
  group is not reassociated.
- **Take-over.** The worker opens an "agent input" window from just before
  each agent `Input.*` command until 400 ms after its answer. Trusted pointer,
  key, wheel or touch input the page reports outside such a window sends
  `takeover` with `active: true`, repeated every 5 s while it continues;
  "Hand back" or 30 s without input sends `active: false`.
- **Overlay.** A closed shadow root on an element of its own, never an iframe:
  `chrome.debugger` detaches from a page that contains an extension frame (R3).
- **Side panels and windows.** Each side panel says which window it belongs
  to (`chrome.windows.getCurrent`; the panel page open as a tab belongs to its
  tab's window, whatever it claims). The newest panel of a window wins; the
  one it replaces is told so. Picking is armed only in windows with a panel,
  the Pick button arms only its own window, and a pick goes only to the panel
  of the picked tab's window, bound to the conversation that panel shows at
  the click. Connection state is the only thing every panel receives.
- **Share this tab.** Share acts on the active tab of the panel's window for
  the conversation the panel shows. The worker checks the panel is still that
  window's, the conversation is still the one shown, and the tab is still the
  active one on the same page (no load since the panel showed it), is an
  `http(s)` page that is not the console, not pinned, not in a private
  window, and not in any group but this conversation's (another
  conversation's or the user's own group is refused; nothing is moved). It
  asks the relay with `share.prepare`, checks everything again, groups the
  tab (creating the group in the tab's window; a group in another window is
  refused) and reports success only when Chrome says the tab is in the
  group. The tab is `tabOrigin: "user"`: the agent lists it behind its own
  tabs and uses it only after selecting it (R6). Stop sharing ungroups exactly
  the tab the panel showed from exactly the group it showed, also while the
  console is away.
- **Design notes.** The current panel can hold one short-lived lease on the
  active top-frame document and navigation entry. A tab or chat switch pauses
  marking and hides the notes; verified Resume is explicit. Page replacement
  clears the lease. A mark and agent input cannot own the same tab together.
  Number badges follow original elements, never a new match for a selector.
  Comments and edits stay in the panel. Crops require per-mark consent and
  stricter privacy checks than quick picks. Adding the reviewed brief uses
  the embedded console's normal uploads, not the relay. It neither shares a
  tab nor grants an agent access or changes the chat’s browser preference.
- **Pick screenshots.** Taken only when the picked tab stayed the active tab
  of its window, on the same load, from before the capture until after it
  (tab switches and loads are counted, so a switch away and back is caught),
  and when the image has the page's viewport size; never when a password,
  payment or one-time-code field is the element, inside it, or inside the
  crop. The check traverses nested component roots, including closed ones,
  excluding the extension overlay itself. Editable drafts, selections,
  embedded pages and incomplete inspection also preclude a screenshot.
  When refused, the pick goes without a screenshot and says why.
- **Keep-alive.** A `ping` every 15 s while connected, and a 30 s
  `chrome.alarms` alarm that reconnects a worker Chrome stopped (R9).

The console serves the build at `GET /api/v1/browser/extension-package`
(description) and `GET /api/v1/browser/extension-package/download` (zip).

**Stable folder (managed macOS console).** The managed macOS console keeps
`~/.mono-agent/extensions/chrome/` in step with its build, so the extension is
loaded from there once and each update takes a ↻ on its card. The app supplies
a narrow host adapter (`stableExtension` in `startWebServer`'s options); no
other console has one, and nothing accepts a path or destination. Once per
start, after the console listens and its ingress is up and outside any
request, the console asks the adapter for its publication authority and the
build bytes it verified against the managed runtime, giving it the console's
own liveness (its state lease held, listening, not stopping) and a signal
that fires the moment it starts stopping. A console that a lifecycle command
(install, restart, update) launched is not accepted until that command ends:
the command may still find it unhealthy and restore the previous console. So
the managed host first waits while the console's lifecycle lock is held,
only looking (it never takes, reclaims or writes that lock), for at most five
minutes and not at all once the console stops; then it proves everything
afresh (launchd's console is this process, running what the service record
publishes, from a verified runtime) and hands over only if no lifecycle lock
was taken or released meanwhile. Each later answer also requires that no
lifecycle command is in progress. A start outside any command (launchd's own
respawn) does not wait. The private
publisher then copies the build into `b/<fingerprint>/` and points the
folder's `manifest.json` at it, asking that authority, bracketed by the
console's liveness, before every change, and the console's liveness once more,
synchronously, right before each change is handed to the system. Startup
never waits for it. Once stopping begins nothing more is handed over; a change
already handed over completes (it cannot be called back), and stopping waits
for that before the lease is released. The description's `stableFolder`
reports one status for this start, kept apart from `build` (what the console
offers) and the connected extension's build (the status): `unsupported` (no
adapter: install from `directory` or the zip, unchanged), `pending`,
`verified` (read back after the last check, while the console still lived,
the folder names exactly `build`), `refused` (a fixed `reason`; this start
did not replace `manifest.json`, though files it staged for a later start may
remain) or `uncertain` (the rename of `manifest.json` was handed over; the
next start reads it back). Only `verified` names a build, and only a viewer
on this computer gets its `path`. Nothing says what Chrome runs. Refusals and
uncertainty are also logged without paths.

**Build fingerprint.** Each build folder carries `build.json`
(`{ schema: 1, algorithm, build, stamps }`) and its fingerprint is compiled
into the worker, the content script, the side panel and the options page. The
fingerprint is SHA-256 over every file (name, length and SHA-256 of its
bytes, sorted by name) with the fingerprint replaced by a fixed placeholder at
exactly the sites `stamps` declares; any other byte change, site or leftover
placeholder fails verification. Same-version builds with different scripts or
assets get different fingerprints. The console reports a build it verified
itself (`build` in the description, `null` otherwise) and the one a worker
announced (`extension.build` in the status); neither authorizes anything.

**Stale and mixed builds.** Chrome keeps the service worker it registered at
the last ↻ or install, even across a restart, while it reads pages and
injected files from the folder as it is now. So the extension never mixes
builds silently (`extension/src/generation.ts`):

- **Own directory.** The worker takes its directory only from its own script
  URL and compiled fingerprint: the flat layout (`background.js`) or
  `b/<fingerprint>/background.js`, nothing else. It injects that directory's
  `content.js` and binds only that directory's `sidepanel.html`.
- **Own build still on disk.** The worker re-reads its directory's
  `build.json` (`no-store`, at most every 5 s, never longer than 2 s). While
  it is missing, names another build or cannot be read, the worker drives,
  opens, shares, picks and marks nothing, and tells the agent to have the
  user press ↻. When it is missing or names another build, the worker also
  detaches its debuggers and refuses its panels. Restraint still works: the
  user's input and take-overs, a cancelled pick, ending a mark and dragging a
  tab out of its group.
- **Panel handshake.** The side panel checks its own URL, then sends
  `panel.hello` with its fingerprint and a fresh nonce. It frames the console
  only after `worker.welcome` echoes both, and the worker sends a panel
  nothing before its welcome.
  - **Definite refusal:** `worker.refused`, a worker that speaks first (older
    than the handshake), or a reloaded extension. The panel shows how to
    press ↻, stops talking to the worker and unloads a console it framed.
  - **Not answering for now:** a worker restart, no worker, or no answer
    within 8 s. The panel keeps a framed console, with the message being
    written, but makes it inert (no clicks, keys or its own Send), passes
    nothing on to the worker, drops picks waiting for the console (never
    replaying them) and frames a new console address only after the next
    welcome. A welcome on a new connection resumes it. The guidance is
    conditional here: a ↻ is needed if Chrome restarted after the console
    updated.
- **Content scripts.** Every message names its sender's build. A content
  script stops for good on a worker of another build. It removes its own
  element and listeners and only answers `worker.ping` as stopped. With a
  worker older than build reporting, the overlay and input reports stay but
  picking and notes do not. A content script whose extension was reloaded or
  removed removes everything of its own at its next event, or within 2 s
  while its overlay shows. It never removes page nodes it did not create. A
  page's notes channel must name the worker's build.
- **Each command is fixed to what it was sent for.** When an agent command
  for a tab arrives, the worker notes the relay connection it came over, the
  page the tab shows (its navigation epoch) and the user's latest take-over
  of the tab. The command runs only while all three still hold. Nothing is
  carried over to another page, past a take-over or to another connection:
  the agent sends a new command for what it sees now.
- **Page protection per command.** Setup and reads need no protection from
  the page: domain enables, lifecycle and auto-attach, the emulation and
  network setup agents send to every tab, an empty-source world script, and
  reads of the frame tree, layout, DOM, accessibility tree and pixels.
  Everything else does, including input, page script, DOM changes, dialogs and
  navigating a web page: the worker asks the content script in the tab's
  current main document (`worker.ping`, frame 0) right before each such
  command.
  - It runs only on a live answer from this build, for the page the command
    was sent for. If the tab loads another page first, the command is
    refused, even when the new page answers.
  - Silence is never remembered. The worker retries while that page loads
    and refuses after 10 s.
  - A new blank tab (`about:blank`, nothing on the way) may be navigated
    without protection, but nothing else runs there. Nothing else without an
    http(s) address is navigated or driven at all (a `data:`, `file:` or
    error page may hold the user's content), and a navigation is never
    carried over to a page that replaced the blank one, blank or not.
  - A dialog blocks its page's script, so the worker never answers a dialog;
    the user does.
  - A page of another build is not driven at all, not even setup.
- **Checked again after every wait.** After every wait, and right before
  Chrome runs the command:
  - the tab is still the conversation's, not revoked or granted again;
  - the relay connection the command came over is still the current one;
  - for a command that acts on the page, the user has not taken the tab over
    since it arrived, even if they handed it back since;
  - the worker's own build is still on disk;
  - the page is still the one the command was sent for;
  - for anything but setup and reads, the user is not driving it. Page
    script counts: it cannot be told apart from an edit, so it waits like
    input until the user hands the tab back.

  A debugger that attached for a connection that ended meanwhile is detached
  at once, and nothing is replayed into it. An answer is sent only over the
  connection that asked for it: a console that reconnects never hears what
  the earlier connection asked for.

  Agent input reserves the tab against design-note marks from the moment it
  is accepted, but the window in which the page's trusted input counts as
  the agent's opens only at dispatch. The user's own input while a command
  waits is a take-over.

None of this reloads the extension or asks for a permission.

## The owner's console view of one group

Three routes on the public console port, each a POST with the exact Origin
(tab titles are private and a GET carries no Origin to check), for an
existing, unarchived, ordinary web conversation (404 otherwise). Answers carry
`Cache-Control: no-store`; nothing is stored, logged or broadcast.

- `POST /api/v1/browser/threads/:threadId` with `{}`: the group now, as
  `{ connected, sessionOpen, platform, features, group: { title }, tabs: [{ targetId, title, host, origin, active, userDriving }], driver, handoff }`.
  `host` is the host name only, never a path or query. Reading it never opens
  a session, attaches a debugger or touches another conversation; while the
  relay has no open session for the conversation (no agent used it since
  Chrome connected), `sessionOpen` is false and `tabs` is empty.
- `POST /api/v1/browser/threads/:threadId/focus` with `{ targetId }`: bring
  exactly that tab of the group to the front (feature `focus`; 409
  `browser_extension_outdated` without it). Answers
  `{ active, windowFocused }` as Chrome reports them; 404
  `browser_tab_gone` when the tab left the group.
- `POST /api/v1/browser/threads/:threadId/screenshot` with `{ targetId }`: an
  `image/jpeg` of exactly that tab, taken now with `Page.captureScreenshot` on
  that tab's own debugger session. Nothing is focused or activated to take it;
  a background tab or a minimized window may not render in time (504
  `browser_capture_timeout`). One capture at a time per conversation, at most
  one every 2 s (429), at most 8 MiB. An answer from an extension that
  reconnected, or for a tab that left the group meanwhile, is discarded (404).
  The extension itself asks Chrome whether the tab is in the conversation's
  group when the capture command arrives and again before it sends the image,
  so a tab dragged out is never captured on the strength of a late tab event.
  Needs an open session (409 `browser_session_closed`).

## Status

`GET /api/v1/browser/status` and the `browser.changed` event on
`/api/v1/events` carry the same payload:

```json
{
  "connected": true,
  "extension": { "version": "0.1.0", "protocol": 1, "connectedAt": "2030-01-02T12:00:00.000Z", "platform": "mac", "features": ["focus", "probe"], "build": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", "layout": "versioned" },
  "groups": [{ "threadId": "thread-example", "tabCount": 2, "sharedTabCount": 1, "agentConnected": true, "driver": "agent" }],
  "handoffs": [{ "handoffId": "handoff-example", "threadId": "thread-example", "reason": "Sign in to the example site, then press Done.", "expiresAt": "2030-01-02T12:10:00.000Z" }]
}
```

Two optional fields help set-up say what to do. `refused` is
`{ version, protocol, at }` of the last extension refused for speaking another
protocol, until a compatible one connects. `replacedAt` lists when recent
connections (at most five) replaced the one before them; several within a
minute mean two Chrome profiles, or two copies of the extension, taking turns.

Status carries no tab titles or addresses. A card above the composer shows
this chat’s active session or retained group, takeover and waiting requests.
Connecting Chrome alone never creates a card. Trigger chats never show one.

`driver` is `user` during a take-over, `agent` within 10 s of agent input or
navigation, and `idle` otherwise.
