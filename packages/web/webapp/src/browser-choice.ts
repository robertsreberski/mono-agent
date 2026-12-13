import { createContext, useMemo, useCallback, useLayoutEffect, useRef, useState } from "react";
import { allowedExtensionOrigins, isSidePanelEmbed } from "./extension-bridge";
import type { AgentSummary, Bootstrap, ThreadSummary } from "./types";

type Store = ReturnType<typeof import("./console-store").useConsoleStore>;
interface Draft {
  readonly text: string;
  readonly quote?: unknown;
  readonly attachments: readonly { readonly id: string }[];
}
export const KeepReviewDraft = createContext<((attachments: readonly import("@assistant-ui/react").Attachment[], quote: unknown) => void) | null>(null);
export const BrowserSendContext = createContext<((store: Store, draft: Draft) => boolean) | null>(null);

export type BrowserMode = "off" | "shared" | "isolated";
/** What one Send carries. `computer` is the Use Computer selection (see computer-choice.ts). */
export interface BrowserSend {
  readonly mode: BrowserMode;
  readonly computer?: true;
  readonly instance?: string;
  /**
   * What the agent may start itself, per capability not selected here: `auto`
   * when the user made no choice, `off` after an explicit Off. Canonical key
   * order (browser, computer). Never a grant: the console and agent decide.
   */
  readonly agentEntry?: AgentEntrySend;
}
export interface AgentEntrySend { readonly browser?: "auto" | "off"; readonly computer?: "auto" | "off" }

/** Canonical (browser before computer), or undefined when empty. */
export function agentEntrySend(browser: "auto" | "off" | undefined, computer: "auto" | "off" | undefined): AgentEntrySend | undefined {
  return browser === undefined && computer === undefined ? undefined
    : { ...(browser === undefined ? {} : { browser }), ...(computer === undefined ? {} : { computer }) };
}
export function browserMode(value: unknown): BrowserMode {
  if (value === undefined) return "off"; // Older recorded drafts.
  if (value === "off" || value === "shared" || value === "isolated") return value;
  throw new Error("Unknown browser choice. Remove this recording rather than replaying it.");
}

/** A layout hint (including ?embed=sidepanel) is not evidence of a trusted parent. */
export function verifiedPanel(ids: readonly string[] | undefined, embedded = isSidePanelEmbed(),
  parentOrigin = window.location.ancestorOrigins?.[0]): boolean {
  return embedded && !!parentOrigin && allowedExtensionOrigins(ids).has(parentOrigin);
}

const key = (source: string, thread: string | null) => JSON.stringify([source, thread]);

/** Window-local preferences, never credentials. Identity of a draft entry is its edit revision. */
export function useBrowserChoice(bootstrap: Bootstrap | null, source: string | null, thread: string | null,
  threads: readonly ThreadSummary[], selected: AgentSummary | null, live = true) {
  // `explicit` separates a user's own choice (including an explicit Off) from
  // the neutral default, so later agent-initiated entry can never override it.
  const choices = useRef(new Map<string, { mode: BrowserMode; panelDefault?: boolean; explicit?: true }>());
  const [, refresh] = useState(0);
  const id = key(source ?? "", thread);
  const panel = verifiedPanel(bootstrap?.browserExtension?.ids);
  const choice = choices.current.get(id);
  const mode = choice?.panelDefault && !panel ? "off" : choice?.mode ?? "off";
  const pendingPanel = panel && !choice;
  // Only a live, ready composer can opt a verified panel in. Pin the first
  // decision even when unavailable; reconnecting must not change the draft.
  const settlePanel = useCallback((ready: boolean) => {
    if (choices.current.has(id)) return;
    choices.current.set(id, ready ? { mode: "shared", panelDefault: true } : { mode: "off" });
    refresh(value => value + 1);
  }, [id]);
  // Pin the first usable default. A late bootstrap refresh must not enable an
  // already visible composer. A revoked allowlist cannot keep a panel default.
  useLayoutEffect(() => {
    // The device snapshot omits the extension allowlist. It must not pin an
    // unverified default before the first live bootstrap has arrived.
    if (source && bootstrap && live && !panel && !choices.current.has(id)) choices.current.set(id, { mode: "off" });
    if (!panel) for (const [name, entry] of choices.current) {
      if (entry.panelDefault) choices.current.set(name, { mode: "off" });
    }
    for (const item of threads) if (item.archivedAt) choices.current.delete(key(item.sourceId, item.id));
  }, [bootstrap, id, live, panel, source, threads]);
  const choose = useCallback((next: BrowserMode) => {
    choices.current.set(id, { mode: next, explicit: true });
    refresh(value => value + 1);
  }, [id]);
  /** Back to the neutral default, where the agent may start the isolated browser itself. */
  const allowAgent = useCallback(() => {
    choices.current.set(id, { mode: "off" });
    refresh(value => value + 1);
  }, [id]);
  const forget = useCallback((item: ThreadSummary) => { choices.current.delete(key(item.sourceId, item.id)); }, []);
  const birth = useCallback((sourceId: string) => {
    const draft = key(sourceId, null);
    const entry = choices.current.get(draft);
    return (created: ThreadSummary) => {
      if (!entry || created.sourceId !== sourceId || entry !== choices.current.get(draft)) return;
      const target = key(sourceId, created.id);
      if (!choices.current.has(target)) choices.current.set(target, entry);
      choices.current.delete(draft);
    };
  }, []);
  const instance = selected?.browserIntentInstance;
  const explicit = choice?.explicit === true && !(choice.panelDefault && !panel);
  return useMemo(() => {
    const send: BrowserSend = mode === "off" ? { mode } : { mode, instance };
    // Neutral: no browser selected and no explicit Off from the user.
    const neutral = mode === "off" && !explicit && !pendingPanel;
    return { mode, explicit, neutral, panel, pendingPanel, settlePanel, choose, allowAgent, forget, birth, send };
  }, [allowAgent, birth, choose, explicit, forget, instance, mode, panel, pendingPanel, settlePanel]);
}
