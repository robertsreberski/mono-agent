import { useSyncExternalStore } from "react";

export interface SettingsDraft {
  readonly model: string;
  readonly effort: string;
  readonly context1M?: boolean | null;
}

export function hasSettingsDraft(draft: SettingsDraft | null, saved: { readonly model?: string | null; readonly effort?: string | null; readonly context1M?: boolean | null } | null | undefined): boolean {
  return draft !== null && (draft.model !== (saved?.model ?? "") || draft.effort !== (saved?.effort ?? "")
    || (draft.context1M ?? null) !== (saved?.context1M ?? null));
}

const drafts = new Map<string, SettingsDraft>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const notify = () => { for (const listener of listeners) listener(); };

export const getSettingsDraft = (sourceId: string): SettingsDraft | null => drafts.get(sourceId) ?? null;
export const useSettingsDraft = (sourceId: string): SettingsDraft | null =>
  useSyncExternalStore(subscribe, () => getSettingsDraft(sourceId), () => null);
export const setSettingsDraft = (sourceId: string, draft: SettingsDraft): void => {
  const previous = drafts.get(sourceId);
  if (previous?.model === draft.model && previous.effort === draft.effort && (previous.context1M ?? null) === (draft.context1M ?? null)) return;
  drafts.set(sourceId, draft);
  notify();
};
export const discardSettingsDraft = (sourceId: string): void => {
  if (drafts.delete(sourceId)) notify();
};
export const clearSettingsDraftIfEqual = (sourceId: string, saved: SettingsDraft): void => {
  const draft = getSettingsDraft(sourceId);
  if (draft?.model === saved.model && draft.effort === saved.effort && (draft.context1M ?? null) === (saved.context1M ?? null)) discardSettingsDraft(sourceId);
};
