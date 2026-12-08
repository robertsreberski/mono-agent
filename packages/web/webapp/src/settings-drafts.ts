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
const pendingSaves = new Set<string>();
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

// Like the draft, a pending write belongs to the source, not a mounted leaf.
export const useSettingsSaving = (sourceId: string): boolean =>
  useSyncExternalStore(subscribe, () => pendingSaves.has(sourceId), () => false);

export function beginSettingsSave(sourceId: string): (() => void) | null {
  if (pendingSaves.has(sourceId)) return null;
  pendingSaves.add(sourceId);
  notify();
  return () => { if (pendingSaves.delete(sourceId)) notify(); };
}
