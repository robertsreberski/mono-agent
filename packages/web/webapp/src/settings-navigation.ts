import { isSettingsSection, ownedSettingsEntry, pushMobileHistoryEntry, replaceMobileHistoryEntry, type SettingsLeaf, type SettingsSection } from "./mobile-history";

export const parseSettingsParam = (href: string): SettingsSection | null | undefined => {
  const value = new URL(href).searchParams.get("settings");
  if (value === "index") return null;
  if (value === "restart") return "agent"; // Legacy section link.
  return isSettingsSection(value) ? value : undefined;
};

export const stripSettingsParam = (href: string): string => {
  const url = new URL(href);
  url.searchParams.delete("settings");
  return url.href;
};

export const pushSettingsEntries = (section: SettingsLeaf | null, sourceId?: string): void => {
  if (ownedSettingsEntry() !== null) return;
  pushMobileHistoryEntry({ version: 1, surface: "settings", section, depth: 1, ...(sourceId === undefined ? {} : { sourceId }) });
};

export function navigateSettingsHistory(section: SettingsLeaf | null, kind: "internal" | "external", sourceId?: string): void {
  const current = ownedSettingsEntry();
  if (!current) { pushSettingsEntries(section, sourceId); return; }
  if (section === null && current.depth === 2) { window.history.back(); return; }
  const entry = { version: 1, surface: "settings", section,
    ...(sourceId === undefined ? {} : { sourceId }) } as const;
  if (kind === "internal" && section !== null && current.section === null) {
    pushMobileHistoryEntry({ ...entry, depth: 2, directoryChild: true });
  } else {
    replaceMobileHistoryEntry({ ...entry, depth: current.depth, ...(current.directoryChild ? { directoryChild: true } : {}) });
  }
}

export const closeSettingsHistory = (): void => {
  const entry = ownedSettingsEntry();
  if (entry !== null) window.history.go(-entry.depth);
};

/** A source-qualified init handoff must never fall back to a different agent. */
export function consoleHandoffTarget(href: string): string | null {
  const url = new URL(href);
  const target = url.searchParams.get("agent");
  return target !== null && target.length > 0 && target.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(target) ? target : null;
}
