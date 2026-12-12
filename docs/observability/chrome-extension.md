---
title: "mono-agent for Chrome"
description: "Install the Chrome extension that puts the web console in Chrome's side panel, lets a conversation's agent work in its own tab group, and turns any page element into a message attachment."
sidebar:
  order: 6
---

"mono-agent for Chrome" connects your own Chrome to the
[web console](/observability/web-console/) running on the same computer. It
does three things:

- **Side panel.** The console opens in Chrome's side panel next to the page
  you are looking at.
- **Shared Chrome for agents.** A conversation's agent can open and use tabs in
  your Chrome, with your logins. Each conversation gets its own tab group, and
  you can watch, take over, or hand a tab back at any time.
- **Pick & comment.** Alt/Option-click any element on a page, and a screenshot
  of it plus its selector, text and HTML land in your message as two
  attachments.

## Requirements

- Chrome 125 or newer, on the computer that runs the console.
- The console reachable at `http://localhost:5050` (the default) or another
  `localhost`, `127.0.0.1` or HTTPS address. The console only accepts the
  extension's connection from the same computer, and the side panel needs a
  secure address for the microphone and offline features.

## Install

The console serves the extension that matches its own version.

1. In the console, open **Settings → Console → Chrome extension**.
2. Choose **Download .zip** and unzip it. When Chrome runs on the same
   computer, you can use the folder shown there instead.
3. In Chrome, open `chrome://extensions` and turn on **Developer mode**.
4. Choose **Load unpacked** and select the `mono-agent-for-chrome` folder.
5. Click the mono-agent icon in the toolbar (pin it first if you like). The side
   panel opens with the console.

If your console does not run at `http://localhost:5050`, open the extension's
options (right-click the icon, then **Options**) and enter its address. The
Settings page shows **Connected** once the extension reached the console.

To update, replace the folder with a newer download and press the reload
button on the extension's card in `chrome://extensions`. If the side panel then
says **Open the console in a tab to finish updating**, do that once: the
console tab picks up the new version, and the side panel works again.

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

## The Browser card

Each turn that uses the browser shows one **Browser** card in the
conversation: where the agent works (**Chrome on Mac**, an **Isolated
browser** without your logins, or both), its latest steps such as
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
- A turn that used both browsers marks every step **Chrome** or **Isolated**,
  and the buttons say **Show Chrome tab** and **Screenshot Chrome tab**.
- Typed text never appears on the card: a step reads `Filled “Email”`.
- Once the turn is over, the card becomes one **Browser** row in the
  conversation's Activity. Opening it shows the group's tabs when Chrome is
  connected; nothing is read until you open it.

Only turns you type in a web conversation use shared Chrome. Scheduled jobs,
webhooks and other channels never do. When the extension is not connected, the
agent is told that it has an isolated browser without your logins; it never
switches silently.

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

The open conversation's message box gets two attachments: a PNG of the element
and a Markdown note with the page, the element's CSS selector, its text and an
excerpt of its HTML. Add your comment and send. The side panel's top bar says
**Added to message** for a moment; if the screenshot could not be taken, it says
so in red until your next pick, and the Markdown note is still attached.

## Limits

- The extension is loaded unpacked. Chrome may remind you about developer-mode
  extensions at startup.
- An agent in shared Chrome works with your logged-in pages. It cannot change
  cookies, permissions or other browser-wide settings, but it can read what
  those pages show.
- Pages Chrome protects, such as `chrome://` pages and the Chrome Web Store,
  cannot be used by agents or picked from.
- Chrome on another computer (for example over Tailscale) is not supported yet.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| Settings shows **Not connected** | Check that the console runs and that the extension's options name its address. Press **Reconnect** there. |
| The side panel stays empty or says **Open the console in a tab** | Open the console once in a normal tab, then reopen the side panel. |
| An agent says shared Chrome is not connected | Open Chrome; the extension reconnects within 30 seconds of Chrome starting. |
| An agent says the user is driving the tab | Press **Hand back** in that tab, or wait 30 seconds. |
| The microphone does not work in the side panel | Use the console at `localhost` or HTTPS, and allow the microphone when Chrome asks. |

For the protocol between the console and the extension, see
[`packages/web/BROWSER-RELAY.md`](https://github.com/robertsreberski/mono-agent/blob/main/packages/web/BROWSER-RELAY.md).
