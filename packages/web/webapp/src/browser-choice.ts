import { createContext, useMemo, useCallback, useLayoutEffect, useRef, useState } from "react";
import type { ThreadSummary } from "./types";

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
export interface AgentEntrySend { readonly browser?: "auto" | "auto-with-chrome" | "off"; readonly computer?: "auto" | "off" }

/** Canonical (browser before computer), or undefined when empty. */
export function agentEntrySend(browser: AgentEntrySend["browser"], computer: "auto" | "off" | undefined): AgentEntrySend | undefined {
  return browser === undefined && computer === undefined ? undefined
    : { ...(browser === undefined ? {} : { browser }), ...(computer === undefined ? {} : { computer }) };
}
export function browserMode(value: unknown): BrowserMode {
  if (value === undefined) return "off"; // Older recorded drafts.
  if (value === "off" || value === "shared" || value === "isolated") return value;
  throw new Error("Unknown browser choice. Remove this recording rather than replaying it.");
}

const key = (source: string, thread: string | null) => JSON.stringify([source, thread]);

/** Local to this window. A captured Send retains its revocation token even
 * across chat creation and an Off → on toggle before its receipt arrives. */
export function useBrowserChoice(source: string | null, thread: string | null, threads: readonly ThreadSummary[],
  revoke?: { off: (threadId: string) => void } | { legacyStop: (threadId: string, turnId: string) => void }) {
  const choices = useRef(new Map<string, { off: boolean; legacyTurn?: string }>());
  const [, refresh] = useState(0);
  const id = key(source ?? "", thread);
  const entry = choices.current.get(id) ?? { off: false };
  useLayoutEffect(() => {
    if (source && !choices.current.has(id)) choices.current.set(id, entry);
    for (const item of threads) {
      const itemKey = key(item.sourceId, item.id);
      if (item.archivedAt) choices.current.delete(itemKey);
      const choice = choices.current.get(itemKey);
      if (choice?.legacyTurn && item.runState.id === choice.legacyTurn && item.runState.status !== "running") delete choice.legacyTurn;
    }
  }, [entry, id, source, threads]);
  const explicit = entry.off;
  // Only older consoles need a receipt to identify the turn. Never repeat a
  // thread-wide Off from a late receipt: newer sends may already be queued.
  const legacyStop = revoke && "legacyStop" in revoke ? revoke.legacyStop : undefined;
  const legacyAccepted = useMemo(() => legacyStop && ((threadId: string, turnId: string) => {
    if (entry.off) legacyStop(threadId, turnId);
    else entry.legacyTurn = turnId;
  }), [entry, legacyStop]);
  const off = revoke && "off" in revoke ? revoke.off : undefined;
  const choose = useCallback((_next: "off") => {
    entry.off = true;
    refresh(value => value + 1);
    if (!thread) return;
    if (off) { off(thread); return; }
    const run = threads.find(item => item.sourceId === source && item.id === thread)?.runState;
    const turn = run?.status === "running" && run.id ? run.id : entry.legacyTurn;
    if (turn) legacyStop?.(thread, turn);
  }, [entry, legacyStop, off, source, thread, threads]);
  const allowAgent = useCallback(() => {
    // Reconfirming Auto must preserve the token captured by in-flight sends:
    // a later Off must still revoke them, including late legacy receipts.
    if (!entry.off) return;
    choices.current.set(id, { off: false });
    refresh(value => value + 1);
  }, [entry, id]);
  const forget = useCallback((item: ThreadSummary) => { choices.current.delete(key(item.sourceId, item.id)); }, []);
  const birth = useCallback((sourceId: string) => {
    const draft = key(sourceId, null);
    const original = choices.current.get(draft);
    return (created: ThreadSummary) => {
      if (!original || created.sourceId !== sourceId || original !== choices.current.get(draft)) return;
      const target = key(sourceId, created.id);
      if (!choices.current.has(target)) choices.current.set(target, original);
      choices.current.delete(draft);
    };
  }, []);
  return useMemo(() => ({ explicit, neutral: !explicit, revoked: () => entry.off, legacyAccepted, choose, allowAgent, forget, birth }),
    [legacyAccepted, allowAgent, birth, choose, entry, explicit, forget]);
}
