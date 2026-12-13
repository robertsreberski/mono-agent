/**
 * What the side panel's tab row says and offers, from the state the panel
 * knows: its connection, the console's conversation and the worker's view of
 * the window's active tab. Pure, so every state is unit-tested; sidepanel.ts
 * only renders the result.
 */
import { GROUP_CSS_COLORS, type ConnectionState, type PanelContext, type PanelTarget } from "./shared.js";

export interface TabRowState {
  readonly connection: ConnectionState | null;
  readonly consoleReady: boolean;
  readonly context: PanelContext | null;
  readonly target: PanelTarget | null;
  readonly pending: { readonly action: "share" | "unshare" } | null;
  /** The outcome of the last request, shown until the next change. */
  readonly result: { readonly ok: boolean; readonly action: "share" | "unshare"; readonly text: string } | null;
  readonly superseded: boolean;
  /** Why the panel serves nothing (it shows how to reload the extension instead). */
  readonly blocked?: string;
}

export interface TabRowAction {
  readonly kind: "share" | "unshare";
  readonly label: string;
  readonly ariaLabel: string;
  readonly busy: boolean;
}

export interface TabRowView {
  readonly text: string;
  readonly tone: "muted" | "shared" | "error" | "done";
  /** CSS colour of the conversation group the tab is in, if any. */
  readonly swatch: string | null;
  readonly action: TabRowAction | null;
}

/** A conversation title for a button: short, the full one goes in the accessible name. */
export function shortTitle(title: string, max = 28): string {
  const clean = title.replace(/\s+/gu, " ").trim();
  if (clean.length <= max) return clean;
  const space = clean.lastIndexOf(" ", max - 1);
  return `${clean.slice(0, space > max / 2 ? space : max - 1)}…`;
}

const RESTRICTED_TEXT = {
  chrome_page: "Chrome doesn't let mono-agent use this page.",
  console_page: "This is the console.",
  file_page: "Files on this computer can't be shared.",
  private_window: "Tabs in private windows aren't shared.",
  pinned: "Unpin this tab to share it.",
} as const;

export function tabRowView(state: TabRowState): TabRowView {
  const muted = (text: string): TabRowView => ({ text, tone: "muted", swatch: null, action: null });
  if (state.superseded) return muted("Another mono-agent panel is open for this window.");
  if (state.blocked !== undefined) return muted(`${state.blocked}: Chrome is not shared from this panel.`);
  const tab = state.target?.tab ?? null;
  if (state.target === null) return muted("Looking at this window…");
  if (tab === null) return muted("No tab is open in this window.");
  const group = tab.group;
  const host = tab.host.length > 0 ? tab.host : "This tab";
  const result = state.result === null ? null : { text: state.result.text, tone: state.result.ok ? "done" as const : "error" as const };
  if (group.kind === "unconfirmed") return muted("Not shared. Drag this tab out of the group to try again.");
  if (group.kind === "conversation") {
    const here = state.context?.threadId === group.thread;
    const busy = state.pending?.action === "unshare";
    return {
      text: result?.text ?? (here ? `Shared with this conversation · ${host}` : `Shared with “${shortTitle(group.title.replace(/^mono · /u, ""))}”`),
      tone: result?.tone ?? "shared",
      swatch: GROUP_CSS_COLORS[group.color],
      action: {
        kind: "unshare", label: busy ? "Stopping…" : "Stop sharing", busy,
        ariaLabel: `Stop sharing ${host} with ${here ? "this conversation" : `“${group.title}”`}`,
      },
    };
  }
  if (result !== null && state.result?.action === "unshare") return { text: result.text, tone: result.tone, swatch: null, action: null };
  if (tab.restricted !== null) return muted(RESTRICTED_TEXT[tab.restricted]);
  if (group.kind === "other") return muted(`In the tab group “${shortTitle(group.title || "Untitled")}”. Drag it out of the group to share it.`);
  if (state.connection?.status !== "connected" || !state.target.relay.connected) return muted("Not connected to the console.");
  if (!state.consoleReady || state.context === null) return muted("Waiting for the console…");
  if (!state.target.relay.share) return muted("Update the console to share from here, or drag the tab into the conversation's group.");
  if (state.context.sourceId === null) return muted("Open a conversation to share this tab.");
  if (state.context.threadId === null) return muted("Send a first message to share tabs with this conversation.");
  if (state.context.shareable === false) return muted("This conversation can't use Chrome.");
  const title = state.context.title?.trim() || "this conversation";
  const busy = state.pending?.action === "share";
  return {
    text: result?.text ?? host,
    tone: result?.tone ?? "muted",
    swatch: null,
    action: {
      kind: "share", label: busy ? "Sharing…" : `Share with “${shortTitle(title)}”`, busy,
      ariaLabel: `Share ${host} with the conversation “${title}”`,
    },
  };
}
