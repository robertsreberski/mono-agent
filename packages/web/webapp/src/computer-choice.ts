import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ThreadSummary } from "./types";

/**
 * Use Computer for new messages in one chat, in this window only.
 *
 * - `default`: no choice yet (neutral). Sends carry nothing.
 * - `off`: the user turned it off here. Nothing may turn it back on for them.
 * - `on`: pinned by the user for new messages until removed or reload.
 *
 * Only `on` adds the selection to a Send. `default` lets the agent start
 * desktop control itself when it needs it (sent as `agentEntry.computer:
 * "auto"`); an explicit `off` never does. Not a credential or durable setting.
 */
export type ComputerChoiceState = "default" | "off" | "on";

const key = (source: string, thread: string | null) => JSON.stringify([source, thread]);

export function useComputerChoice(source: string | null, thread: string | null, threads: readonly ThreadSummary[]) {
  // Entry identity is its edit revision, like the browser choice.
  const choices = useRef(new Map<string, { readonly state: "off" | "on" }>());
  const [, refresh] = useState(0);
  const id = key(source ?? "", thread);
  const state: ComputerChoiceState = choices.current.get(id)?.state ?? "default";
  useLayoutEffect(() => {
    for (const item of threads) if (item.archivedAt) choices.current.delete(key(item.sourceId, item.id));
  }, [threads]);
  const choose = useCallback((on: boolean) => {
    choices.current.set(id, { state: on ? "on" : "off" });
    refresh(value => value + 1);
  }, [id]);
  /** Back to the neutral default, where the agent may start desktop control itself. */
  const reset = useCallback(() => {
    choices.current.delete(id);
    refresh(value => value + 1);
  }, [id]);
  const forget = useCallback((item: ThreadSummary) => { choices.current.delete(key(item.sourceId, item.id)); }, []);
  /** A new chat keeps the choice its draft had once the conversation exists. */
  const birth = useCallback((sourceId: string) => {
    const draft = key(sourceId, null);
    const entry = choices.current.get(draft);
    return (created: ThreadSummary) => {
      if (!entry || created.sourceId !== sourceId || entry !== choices.current.get(draft)) return;
      const target = key(sourceId, created.id);
      if (!choices.current.has(target)) choices.current.set(target, entry);
      choices.current.delete(draft);
      refresh(value => value + 1);
    };
  }, []);
  return useMemo(() => ({ state, on: state === "on", choose, reset, forget, birth }), [birth, choose, forget, reset, state]);
}
