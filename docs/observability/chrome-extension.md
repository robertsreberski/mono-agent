---
title: "mono-agent for Chrome"
description: "Install the Chrome extension that puts the web console in Chrome's side panel, lets a conversation's agent work in its own tab group, and turns any page element into a message attachment."
sidebar:
  order: 6
---

"mono-agent for Chrome" connects your own Chrome to the
[web console](/observability/web-console/) running on the same computer. It
does four things:

- **Side panel.** The console opens in Chrome's side panel next to the page
  you are looking at.
- **Shared Chrome for agents.** A conversation's agent can open and use tabs in
  your Chrome, with your logins. Each conversation gets its own tab group, and
  you can watch, take over, or hand a tab back at any time.
- **Share this tab.** Share the page you are looking at with the conversation
  open in the side panel, and stop sharing it with one click.
- **Pick & comment.** Alt/Option-click any element on a page (or press **Pick
  element** in the side panel, then click it), and a note with its selector,
  layout details and HTML plus a screenshot land in your message as two
  attachments. For several changes, use **Design notes** to review them together.

## Requirements

- Chrome 125 or newer, on the computer that runs the console.
- The console reachable at `http://localhost:5050` (the default) or another
  `localhost`, `127.0.0.1` or HTTPS address. The console only accepts the
  extension's connection from the same computer, and the side panel needs a
  secure address for the microphone and offline features.

## Install

The console ships the extension that matches its own build, in a folder on
the console's computer. **Settings → Console → Chrome extension** walks you
through connecting it; open it in Chrome on that computer. There is nothing to
download or unzip.

The managed console on a Mac (`mono-agent web start`) keeps a **stable
folder**, `~/.mono-agent/extensions/chrome`, that holds its current build.
Load that folder once; after each console update, press ↻ on the extension's
card. Other consoles (on Linux, `web run`, or from source) offer their own
build folder instead, as before.

1. **Open Chrome's extensions page.** Copy `chrome://extensions` from Settings
   and paste it into Chrome's address bar (web pages cannot open it for you).
2. **Turn on Developer mode**, at the top right of that page.
3. **Load unpacked** and choose the folder Settings shows: the stable folder
   when the console keeps one. Copy its path: in the macOS folder dialog press
   <kbd>⌘</kbd> <kbd>⇧</kbd> <kbd>G</kbd>, paste and press Return; on Windows
   paste it into the dialog's address bar; on Linux press <kbd>Ctrl</kbd>
   <kbd>L</kbd> and paste. Then pin **mono-agent for Chrome**; its icon opens
   the console in the side panel. While the console is still preparing its
   stable folder (just after it starts or updates), Settings says so and shows
   it as soon as it is ready.
4. **The console's address.** The extension looks for the console at
   `http://localhost:5050`. When your console runs on another port, Settings
   shows the exact address to enter in the extension's options (**Details →
   Extension options** on its card, or right-click the icon → **Options**).
5. **Wait for Chrome.** Settings follows the console's own record of the
   connection and turns to **Connected** with the extension's version, its
   protocol, Chrome's platform, the time it connected and the build it runs.
   **Test connection** asks the extension for the permissions Chrome granted
   it and its site access, and shows how long it took to answer; it opens no
   tab and drives nothing.

Settings compares the build Chrome runs with the console's own build by their
fingerprints, so it can tell builds apart even when their version numbers are
the same. **Up to date with this console** means Chrome runs exactly the
console's build. **Connected · reload required** means it runs another build
(another fingerprint, another version or a missing ability), with what to do
under **Needs attention**. Settings describes what differs, never which build
is older: the console may have been rolled back. An extension that doesn't
report its build is not assumed to be another one: Settings says it can't
confirm the build and offers the move to the stable folder as an option, after
which it can. Settings reads the console's build again whenever Chrome
reconnects and claims nothing until it has; if that read fails, it says so with
**Try again**. Settings also says when an extension of another protocol was
refused, and when two Chrome profiles (or two copies) keep replacing each
other's connection, with what to do. **What it can do in Chrome** lists every
permission in the extension's manifest and what it is used for.

Opened on a phone, another device, or through an address other than
`localhost` (such as a Tailscale name), the page shows whether Chrome is
connected, whether it runs the console's build and what to do on the console's
computer, and says to open `http://localhost:5050` (or the console's own port)
in Chrome on that computer for set-up; it never shows a folder there.
A console that listens only on another address cannot be reached by the
extension; it needs the console listening on `127.0.0.1` on its computer.

### Updates

After the console updates (and, on a Mac, has its stable folder ready),
Settings says **Connected · reload required**.
First send or copy anything you haven't sent in the side panel (a message, its
attachments, design notes): reloading the extension closes the panel, and that
may be lost. Then press ↻ on the extension's card in `chrome://extensions`.
Settings never reloads the extension for you; once it reconnects, Settings
confirms it runs the console's build. Don't rely on restarting Chrome instead:
Chrome may keep running the build it loaded at the last ↻. If the side panel
then says **Open the console in a tab to finish updating**, do that once: the
console tab picks up the new version, and the side panel works again.

**Moving to the stable folder, once.** When the extension runs from a folder
laid out like a build folder or the download (the folder Settings showed
before the stable folder existed, for example), or doesn't say how its folder
is laid out, ↻ reloads that folder, which may not hold the console's build.
Settings then shows the move. Send or copy anything unsent in the side panel,
then in `chrome://extensions` choose **Load unpacked** and select the stable
folder. It is the same extension, so its card should then show the stable
folder; if it still shows the old one, remove it and load the stable folder
again. If you removed it, enter the console's address in its options again,
and reload pages it was working in. Settings confirms the build once the
extension reconnects; from then on, ↻ is enough.

**When Settings can't confirm the stable folder.** While the console is
preparing the stable folder, or when it couldn't confirm it updated the folder
(for example because an update or restart was in progress, or the folder
wasn't as the console left it), the folder may not hold the console's build,
so ↻ may load another one. Settings says **Connected · another build**, says
why and does not suggest ↻. If the console is still preparing the folder after
five minutes, Settings stops checking and offers **Check again**. The console
tries again the next time it starts (`mono-agent web restart`). It never
overwrites or deletes anything in the folder that it didn't write. To start
the folder afresh, rename `~/.mono-agent/extensions` (for example to
`extensions-old`), run `mono-agent web restart`, then press ↻ when Settings
asks. Until the folder is ready you can load the console's own build folder,
which Settings shows instead (send or copy anything unsent in the side panel
first), and move back once.

## Check the selected agent

**Connected** means Chrome answered the console. It does not mean the agent
can run its browser tools. From the console computer, choose the agent in
Settings, then **Console → Chrome extension → Check agent**. Check the name
beside **Browser tools**. This checks the running service's configuration,
not your terminal. It runs only the selected CLI with `--version`; it does
not open a tab or test access to any site. The side panel and picking page
elements do not require the CLI.

- **Not allowed:** ask the agent owner to review tool policy. `Browser` also
  requires either `Bash` or `Exec`; `BrowserStatus` and `BrowserHandoff` have
  separate permissions. A sandbox must permit the local relay at `127.0.0.1`.
  The check never changes these permissions.
- **Cannot verify:** check the loopback connection and running agent. Older
  agents need an update and restart. Windows does not support this supervised
  check. For a failed command, check its ownership, executable permissions and
  the agent service's `PATH`.
- **Missing or old CLI:** reuse a trusted installation if available. The
  version check accepts stable 0.x releases from 0.33.1; the setup below is
  pinned to 0.33.1. A version match alone does not test newer releases.

### Which command does the agent use?

You usually don't need a global CLI. The `Browser` tool (shared or isolated)
and **Check agent** use `tools.web.fetch.browserCommand` even when WebFetch
rendering is off:

1. **Set:** use only that executable. An absolute path names one file. A
   bare name, including `"agent-browser"`, selects the first entry with that
   name on the agent service's `PATH`. A missing or unsuitable command never
   switches to Mono Agent's copy.
2. **Omitted:** look for `agent-browser` on that same `PATH` first. Even a
   broken link counts. A dangling, non-executable, unsafe or incompatible first
   match fails rather than trying another copy. An unset or incompletely
   searchable `PATH` does not enable the bundled copy either.
3. **Only if the complete search found no entry:** use the verified CLI
   installed with this agent, by absolute path. A changed selection stops
   the launch. Fix or remove a bad override or service `PATH` entry before
   checking again.

The app uses the official `@agent-browser/cli-*` packages for version 0.45.0
on macOS and glibc Linux (arm64 and x64). If optional dependencies were omitted,
reinstall with them enabled or supply a trusted CLI. On other platforms,
including musl Linux, there is no bundled copy. A copy whose ownership,
install location or pinned bytes can't be verified is refused. For example,
installing a platform package separately beside the app does not make it the
app's copy. A pnpm hard link can't be run directly as the bundled copy; a
managed runtime can make an independent, single-link copy from the app's
pnpm store.

This is the **CLI, not Chrome**. Shared Chrome uses the connected browser.
Isolated browsing and WebFetch rendering need a compatible local browser on
the agent computer. [WebFetch and doctor](../tools/web-research.md#browser-rendering)
use normal OS lookup for bare names. [Settings Review](../reference/console-settings-trust.md)
checks the binding without running it.

### Using a separate CLI

A global npm install can pass without configuration when its `bin` directory
is on the service `PATH`. npm's `agent-browser` link there points to the
package executable, `agent-browser/bin/agent-browser-<target>`, where
`<target>` names this computer's platform, C library and architecture (for
example `darwin-arm64` or `linux-musl-x64`). That file may have exactly one
other hard link: `bin/agent-browser` in the matching `@agent-browser/cli-*`
package nested in the same install. Every directory on both paths must be
writable only by you or `root`, and no symbolic link may lead to the nested
copy. Any other hard link, or another install layout with hard links, fails
the check.

For macOS or Linux (arm64 or x64), run this optional command in a POSIX shell
as the agent account, from a trusted directory outside the workspace, with
Node 24 or newer and npm. It uses a new private folder, skips package scripts
and uses the native executable shipped in the package. Stop if that folder
already exists or the version check fails. No global installation, `sudo` or
separate Chromium download is needed for shared Chrome.

```sh
(
  set -eu
  umask 077
  target=$(node -p 'process.platform + (process.platform === "linux" && !process.report.getReport().header.glibcVersionRuntime ? "-musl" : "") + "-" + process.arch')
  case "$target" in
    darwin-arm64|darwin-x64|linux-arm64|linux-x64|linux-musl-arm64|linux-musl-x64) ;;
    *) echo "Unsupported platform"; exit 1 ;;
  esac
  prefix="$HOME/.local/mono-agent-browser/0.33.1"
  mkdir -p "$HOME/.local/mono-agent-browser"
  mkdir "$prefix"
  npm install --prefix "$prefix" --global=false --ignore-scripts --no-save --no-audit --no-fund agent-browser@0.33.1
  bin="$prefix/node_modules/agent-browser/bin/agent-browser-$target"
  chmod u+x "$bin"
  test "$("$bin" --version)" = "agent-browser 0.33.1"
  echo "$bin"
)
```

Set `tools.web.fetch.browserCommand` in the agent's local configuration to
the printed absolute path (not a shell command). This also selects WebFetch's
executable if browser rendering is already enabled. Leave rendering unchanged.
Commands run separately through a shell still use that shell's `PATH`.
Validate the configuration and restart the agent after changing its configuration
or service environment. Choose **Check again** on the same agent.

## Choose a browser for your message

In the web console, choose **+** (Add files and tools) → **Use Chrome**.
The option explains why it's disabled if Chrome isn't connected or the
agent doesn't support it. Open **Browser options → Chrome settings** to
check your setup. The extension's side panel starts with Chrome selected only
when the connection and agent support are confirmed. If that first check is
slow, **Continue without Chrome** turns it off for this chat. This doesn't
send your message. Press **Send** when you're ready.

If Chrome disconnects, your selection stays in place. Reconnect or click
**Use Browser ×** above the attachments to send without browser tools. If browser
access changes during the send check, review the unsent draft and send again.
The choice stays with this chat in this window, including follow-ups, until
you change it or reload. Each Send uses the choice you see. Changing it
doesn't stop a message already sent or queued.

To work on a page that's already open, **Share** it with this conversation
from the side panel, then ask, for example, “Check the total on the order
page I shared.” Follow up normally. Opening the panel, picking an element,
adding design notes, sharing a tab or mentioning Chrome in a message doesn't start browser work.

**+ → Use Computer** is a separate choice for the agent's desktop tools. It
doesn't share Chrome or change this selection, and you can select both; if
either can't be confirmed, the message isn't run with the other alone. See
[Computer use](/tools/computer-use/#choose-desktop-control-for-a-web-message).

**+ → Browser options** shows the connection and this chat's tab counts. Choose
**Use isolated browser** instead for a fresh browser on the agent’s computer
without your Chrome logins. This requires local browser setup. The extension must
have connected since the console started. The agent won't switch between
browsers in the middle of a request.

When you send with a browser selected, the console checks prerequisites
on the console computer. If the check fails, fix the problem in **Chrome
settings** or turn browser access off and send again. The agent verifies
access independently for every request. If access ends during a turn, check
the page before retrying: some actions may have run. A saved recording keeps
its original browser choice. Check the pending message before retrying.

## Conversations and tab groups

When an agent in a web conversation uses a browser, its tabs open in a tab
group named `mono · <conversation title>`. The group takes the colour of the
conversation's project, or the first colour no other group uses.

- **Your tabs stay yours.** An agent only sees the tabs in its conversation's
  group. Drag a tab into the group to share it; the agent finds it in its tab
  list and uses it only after choosing it. Drag a tab out to take it back.
- **Popups follow the agent.** A tab the agent's page opens joins the group.
- **Grey means paused.** The group turns grey while the console is not
  connected, and when you archive or delete the conversation. Its tabs stay
  open.
- **Closing the group** ends the agent's access to those tabs. The next time
  the agent needs a browser, it starts a new group.

## Share this tab

The side panel's second row is about the tab in front of you, in that
window:

- **Share with “conversation”** puts the tab in the conversation's group,
  creating the group if the conversation has none yet, even before the agent
  has used a browser. The button names the conversation it shares with. The
  agent sees the tab (BrowserStatus lists it) and uses it only after it
  chooses it.
- **Stop sharing** on a shared tab takes it out of the group. It works while
  the console is away too.
- A tab already in another conversation's group shows that conversation and
  offers only Stop sharing. A tab in one of your own tab groups, a pinned tab,
  a tab in a private window, the console itself and pages Chrome protects
  cannot be shared; the row says why.
- If the conversation's group is in another window, drag the tab into it
  instead: Share never moves a tab between windows or out of another group.
- If the tab navigates, another tab comes to the front, or the panel switches
  conversations while you press Share, nothing happens and the row asks you to
  check and try again.

## The Browser card

Each turn that uses the browser shows one **Browser** card in the
conversation: where the agent works (**Chrome on Mac**, an **Isolated
browser** without your logins), its latest steps such as
`Opened “Checkout” → Selected an option in “Delivery” → Waiting for you`, and
whether it needs you.

- **Needs you** shows the agent's whole request with **Done** and **Cancel**.
  On a phone, **Details** opens a sheet with the full request, the group's
  tabs, recent steps and screenshots.
- **Show tab** (on a computer, and in the side panel) brings exactly one tab
  to the front in Chrome: the tab the agent's request names while it waits
  for you, otherwise the tab it acted on last. A request about the whole group
  names no tab, so the card offers none; the tabs are in **Details**. When
  the tab has left the group, the card says so and never shows another one.
  Chrome may take a moment to bring it forward.
- **Screenshot tab** takes a timestamped picture of that one tab now, for you
  only. It is not saved: closing it, leaving the conversation, or the card
  moving on to another tab lets it go. A tab in the background or a minimized
  window may not render; show the tab first. Screenshots the agent takes for
  itself stay in the conversation's record and the agent's context like any
  tool image, and are labelled as the agent's.
- An older turn that used both browsers marks every step **Chrome** or **Isolated**,
  and the buttons say **Show Chrome tab** and **Screenshot Chrome tab**.
- Typed text never appears on the card: a step reads `Filled “Email”`.
- Once the turn is over, the card becomes one **Browser** row in the
  conversation's Activity. Opening it shows the group's tabs when Chrome is
  connected; nothing is read until you open it.

Only an authorized message you send in a web conversation can use shared
Chrome. A connection or a prerequisite check does not authorize a message.
Scheduled jobs, webhooks and other channels never get this access. If Chrome
disconnects, reconnect it. The agent cannot switch to an isolated browser
within the same turn.

## Watching and taking over

While an agent works in a tab, that tab shows a coloured frame, the agent's
pointer, and an **Agent driving · Take over** button at the bottom.

- Click, type or scroll in the tab, or press **Take over**, and the agent's
  clicks, typing and navigation in that tab pause. The button changes to
  **You're driving · Hand back**.
- Press **Hand back**, or stop for 30 seconds, and the agent can continue.
  The agent can still read the page and take screenshots while you drive.

When an agent needs you to sign in, solve a CAPTCHA or confirm something, it
brings the tab to the front with a **needs you** banner. Press **Done** when
you have finished, or **Cancel**. You can answer the same request from the
Browser card or the **Chrome needs you** chip in the conversation header. The agent stops waiting
after 10 minutes.

Chrome shows "mono-agent for Chrome started debugging this browser" while an
agent works in a tab. The extension lets go of a tab after a minute without
agent commands, so the bar comes and goes with the agent's work. If you cancel
the bar, the agent's next command in that tab starts it again; close the group
or turn the extension off to stop the agent.

## Pick & comment

With the side panel open:

- Hold **Alt** (Option on a Mac) and move the pointer to highlight an element,
  then click it. The page does not receive that click.
- Or press **Pick element** in the side panel and click an element. Press Esc
  to cancel.

Picking works in the windows where the side panel is open, and each pick goes
to that window's side panel only, into the conversation it showed when you
clicked. If you switch conversations before it arrives, it waits for that
conversation (up to ten minutes) instead of landing in another one. Picking
does not share the tab.

The message box gets two attachments: a Markdown note, then a PNG of the
element with some context around it. The note has the page, the element's
CSS selector, its box and the viewport, layout flags (clipped by a parent,
covered by another element, wider than the page), its computed layout and
typography styles, its parent chain and neighbours (their shape, never their
text), its text, and an excerpt of its HTML. When the page's development
build declares where the element comes from (react-dev-inspector or
code-inspector-plugin attributes), the note gives that file and line as an
unverified hint; otherwise it says none was declared. Nothing is fetched.

Values typed into or prefilled in form fields, hidden values, and
credential-looking values and URL parameters are replaced with `[redacted]`.
No screenshot is taken when a password, payment or one-time-code field is the
element or is next to it, or when the tab changed while it was taken; the
note says why.

The side panel's top bar says **Adding…** and then **Added to message** once
the console has the attachments. **Added without screenshot** stays in red
with the reason; **Not sure the pick was added** (for example after the
console reloaded) and **Couldn't add the pick** offer **Add again**.

## Design notes

To report several changes on one page, open an existing, unarchived chat
that supports attachments. Select **Design notes** beside **Pick element**.
Use an ordinary web page that isn't pinned or grouped with another conversation.
If the control is still missing, update the extension and console, then reload
the page and panel.

1. Choose **Mark element**, then click an element or focus it and press Enter.
   Esc cancels the mark. Each mark gets a number. Add a comment and repeat.
   Choose a number to edit or delete that note. Removed numbers aren't reused.
2. For a picture, check **Include screenshot for next mark** *before* marking.
   It resets each time. **Draw** lets you drag on the crop or use the arrow
   keys (Shift moves faster) and Space to start and finish a line. **Undo**
   removes a stroke; **Done** saves the drawing. You can remove the image.
3. **Review** the destination, exact Markdown and images. Page text, layout,
   HTML and source hints come from the page and can be misleading. A private
   field or unstable crop can leave a note without a screenshot. Even a
   permitted crop can include sensitive details. Drawing isn't redaction.
4. **Add to message** uploads one numbered Markdown file plus the reviewed
   PNGs to the console. It doesn't send, share the tab or change your browser
   choice. Check the files and browser indicator in the message box before
   pressing **Send**. Remove individual files there like other attachments.

Up to eight notes, 1,000 characters per comment and 64 strokes per image.
The ordinary attachment limits include files already in your message. Notes
expire ten minutes after opening the tray. Collapse the tray or switch tabs
or chats to pause. Return to the original page and chat and choose **Resume**.
Reloading or navigating the page, replacing the panel or losing the connection
to the extension worker clears the tray. The panel doesn't save notes to disk.

If adding fails, free space or reconnect and choose **Try again**. If an
upload times out before the panel asks the console to attach the files, your
notes return to the editor. Choose **Review** and **Add to message** again.
If the result isn't confirmed, choose **Check status** and inspect the message
rather than adding another copy. Checking never adds or uploads files.
**Cancel** can't undo files already added. An upload
may remain on the console even if adding fails or is cancelled. Unsent staged
files become eligible for cleanup after 24 hours; this isn't immediate erasure.

## Limits

- The extension is loaded unpacked. Chrome may remind you about developer-mode
  extensions at startup.
- An agent in shared Chrome works with your logged-in pages. It cannot change
  cookies, permissions or other browser-wide settings, but it can read what
  those pages show.
- Pages Chrome protects, such as `chrome://` pages and the Chrome Web Store,
  cannot be used by agents, shared or picked from. Picks work in the page's
  top frame, not inside its iframes.
- Chrome on another computer (for example over Tailscale) is not supported yet.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| Settings stays on **Waiting for Chrome…** | Check that Chrome runs on the console's computer, Developer mode is on and the extension is turned on. Its options must name the address Settings shows; press **Reconnect** there. |
| Settings says an extension of another protocol was refused | Send or copy anything unsent in its side panel, then remove that extension and load the folder Settings shows. |
| Settings says **Connected · reload required** | Chrome runs another build than the console's, even if the version is the same. Send or copy anything unsent in the side panel, then follow **Needs attention**: press ↻ on the extension's card, or, for a copy not laid out like the stable folder, load the stable folder once. If Settings still shows another build after ↻, load the folder Settings shows. |
| Settings says **Connected · another build** | Settings can't confirm that the console's stable folder holds its build yet (it is being prepared, or the console couldn't confirm an update), so it doesn't suggest ↻. It says why and shows the console's own build folder to load meanwhile; the console tries again the next time it starts. |
| Settings can't confirm which build Chrome runs | The extension doesn't report its build. Optionally load the stable folder once, as Settings shows; Settings then confirms the build. |
| Settings couldn't read the console's extension build | Press **Try again**. Until it reads the build, Settings claims nothing about the build Chrome runs and doesn't show set-up. |
| Chrome says the folder is missing after an update | Chrome can't find the folder it loaded the extension from. Load unpacked the folder Settings shows (the stable folder, where the console keeps one); after that, ↻ is enough. |
| **Test connection** says Chrome couldn't report permissions or site access | Run it again; if it stays, reload the extension the way the test says (it first asks you to send or copy anything unsent in the side panel). |
| **Test connection** warns about site access | On the extension's card choose **Details → Site access → On all sites**. |
| Settings says connections keep replacing each other | Keep the extension in one Chrome profile and remove the other copy (send or copy anything unsent in its side panel first). |
| The side panel stays empty or says **Open the console in a tab** | Open the console once in a normal tab, then reopen the side panel. |
| The side panel says **Reload mono-agent for Chrome** | Its files changed since Chrome loaded it. Press ↻ on the extension's card in `chrome://extensions`, then reopen the side panel. To stop sharing a tab right away, drag it out of its tab group. |
| The side panel says **mono-agent for Chrome isn't answering** | If Chrome restarted after the console updated, press ↻ on the extension's card, then reopen the side panel. Otherwise press **Try again**. A message you were writing stays in the console, which works again once the extension answers. |
| An agent says mono-agent for Chrome must be reloaded, or that a tab runs another build | Press ↻ on the extension's card, then reload the tab the agent names. |
| An agent says mono-agent for Chrome could not confirm its take-over protection in a tab | Answer any dialog open in the tab, let the page finish loading, or reload the tab. Agents can't click, type, run page script or answer dialogs in a page where the extension can't run: an error page, a page Chrome blocks, or site access limited to other sites. The agent can open the page in a new tab instead. |
| An agent says shared Chrome is not connected | Open Chrome; the extension reconnects within 30 seconds of Chrome starting. |
| An agent says the user is driving the tab | Press **Hand back** in that tab, or wait 30 seconds. |
| The microphone does not work in the side panel | Use the console at `localhost` or HTTPS, and allow the microphone when Chrome asks. |

For the protocol between the console and the extension, see
[`packages/web/BROWSER-RELAY.md`](https://github.com/robertsreberski/mono-agent/blob/main/packages/web/BROWSER-RELAY.md).
