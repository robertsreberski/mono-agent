import { lstat, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_WEB_THEME, WEB_CONSOLE_NAME_MAX_CHARACTERS, WEB_THEMES, type WebConsoleAppearance, type WebTheme } from "./contracts.js";
import { WebConsoleError } from "./errors.js";
import { resolveWebStatePaths, type WebStatePathOptions } from "./state-paths.js";

/**
 * Normalize the operator-chosen console label. Control characters are rejected rather
 * than stripped so a typo cannot silently install under a different name than requested.
 */
export function resolveWebConsoleName(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new WebConsoleError("invalid_console_name", "Web console name must be a string.", 400);
  }
  if (/[\u0000-\u001f\u007f-\u009f\u2028-\u202e]/u.test(value)) {
    throw new WebConsoleError(
      "invalid_console_name",
      "Web console name must not contain control characters, line separators, or bidirectional overrides.",
      400,
    );
  }
  const name = value.trim();
  if (name.length === 0) {
    throw new WebConsoleError("invalid_console_name", "Web console name must not be empty.", 400);
  }
  if ([...name].length > WEB_CONSOLE_NAME_MAX_CHARACTERS) {
    throw new WebConsoleError(
      "invalid_console_name",
      `Web console name must be at most ${String(WEB_CONSOLE_NAME_MAX_CHARACTERS)} characters.`,
      400,
    );
  }
  return name;
}

export function resolveWebTheme(value: unknown): WebTheme {
  if (value === undefined) return DEFAULT_WEB_THEME;
  if (typeof value === "string" && (WEB_THEMES as readonly string[]).includes(value)) {
    return value as WebTheme;
  }
  throw new WebConsoleError(
    "invalid_theme",
    `Web console theme must be one of: ${WEB_THEMES.join(", ")}.`,
    400,
  );
}

export function resolveWebMonogram(value: unknown): string | undefined {
  if (value === undefined || value === "") return undefined;
  // The same fixed glyphs render on all platforms with no locale/font dependencies.
  if (typeof value !== "string" || !/^[a-zA-Z0-9]{1,2}$/u.test(value)) {
    throw new WebConsoleError("invalid_monogram", "Use one or two letters A–Z or digits 0–9.", 400);
  }
  return value.toUpperCase();
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new WebConsoleError("invalid_appearance", "Expected a console appearance object.", 400);
  }
  return value as Record<string, unknown>;
}

export function parseConsoleAppearance(value: unknown): WebConsoleAppearance {
  const { theme, name, monogram, ...rest } = record(value);
  if (theme === undefined || Object.keys(rest).length !== 0) {
    throw new WebConsoleError("invalid_appearance", "Supply a theme and optional name and monogram.", 400);
  }
  return { theme: resolveWebTheme(theme), ...fields(resolveWebConsoleName(name), resolveWebMonogram(monogram)) };
}

/** Merge selected edits with the appearance live at the point of mutation. */
export function applyConsoleAppearancePatch(saved: WebConsoleAppearance, value: unknown): WebConsoleAppearance {
  const { theme, name, monogram, ...rest } = record(value);
  if (Object.keys(rest).length !== 0) {
    throw new WebConsoleError("invalid_appearance", "Supply only a theme, name, or monogram.", 400);
  }
  return {
    theme: theme === undefined ? saved.theme : resolveWebTheme(theme),
    ...fields(
      name === undefined ? saved.name : name === null ? undefined : resolveWebConsoleName(name),
      monogram === undefined ? saved.monogram : monogram === null ? undefined : resolveWebMonogram(monogram),
    ),
  };
}

function fields(name?: string, monogram?: string) {
  return { ...(name === undefined ? {} : { name }), ...(monogram === undefined ? {} : { monogram }) };
}

// One atomic row also records the last consumed managed launch request. The
// receipt is not a UI revision: a later explicit CLI override only replaces
// the fields it was asked to change, even if the UI saved in the meantime.
export interface StoredWebConsoleAppearance {
  readonly appearance: WebConsoleAppearance;
  readonly requestId: string | null;
}

export type WebConsoleStartupMode = "seed" | {
  readonly requestId: string;
  readonly previousRequestId: string | null;
  readonly replaceTheme: boolean;
  readonly replaceName: boolean;
};

function isAppearanceRequestId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value);
}

/** Decode a one-shot intent carried by an already identified managed worker. */
export function parseManagedWebAppearanceStartup(raw: string): Exclude<WebConsoleStartupMode, "seed"> {
  try {
    const { requestId, previousRequestId, replaceTheme, replaceName } = record(JSON.parse(raw));
    if (isAppearanceRequestId(requestId) && (previousRequestId === null || isAppearanceRequestId(previousRequestId))
      && requestId !== previousRequestId && typeof replaceTheme === "boolean" && typeof replaceName === "boolean"
      && (replaceTheme || replaceName)) return { requestId, previousRequestId, replaceTheme, replaceName };
  } catch { /* Do not include an env value or parser diagnostic. */ }
  throw new Error("Invalid managed console appearance startup request.");
}

export function selectStartupAppearance(
  stored: StoredWebConsoleAppearance | undefined,
  theme: WebTheme | undefined,
  name: string | null | undefined,
  mode: WebConsoleStartupMode | undefined,
  seed?: Pick<WebConsoleAppearance, "theme" | "name">,
): StoredWebConsoleAppearance {
  const initial = stored ?? {
    appearance: { theme: theme ?? seed?.theme ?? DEFAULT_WEB_THEME, ...fields(name === null ? undefined : name ?? seed?.name) },
    requestId: null,
  };
  if (mode === "seed" || (mode !== undefined && initial.requestId !== mode.previousRequestId)) return initial;
  const replaceTheme = mode === undefined ? theme !== undefined : mode.replaceTheme;
  const replaceName = mode === undefined ? name !== undefined : mode.replaceName;
  return {
    appearance: {
      theme: replaceTheme ? theme ?? DEFAULT_WEB_THEME : initial.appearance.theme,
      ...fields(replaceName ? name ?? undefined : initial.appearance.name, initial.appearance.monogram),
    },
    requestId: mode?.requestId ?? initial.requestId,
  };
}

export const CONSOLE_APPEARANCE_KEY = "console_appearance_v1";

export function readAppearanceSetting(database: DatabaseSync, onInvalid?: () => void): StoredWebConsoleAppearance | undefined {
  // Older console databases (before the settings table) have no appearance.
  if (database.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'settings' AND type = 'table'").get() === undefined) return undefined;
  const row = database.prepare("SELECT value FROM settings WHERE key = ?").get(CONSOLE_APPEARANCE_KEY);
  if (row === undefined) return undefined;
  try {
    const { appearance, requestId } = record(JSON.parse(String(row.value)));
    if (requestId !== null && !isAppearanceRequestId(requestId)) throw new TypeError();
    return { appearance: parseConsoleAppearance(appearance), requestId };
  } catch {
    // A downgraded or damaged settings row is never allowed to prevent the
    // console from serving its UI. Startup will write a fresh, canonical row.
    onInvalid?.();
    return undefined;
  }
}

/** Read-only projection for the CLI; never take the worker lease or initialize a store. */
export async function inspectWebConsoleAppearance(options: WebStatePathOptions = {}): Promise<StoredWebConsoleAppearance | undefined> {
  const { database } = resolveWebStatePaths(options);
  const info = await lstat(database).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (info === undefined) return undefined;
  if (!info.isFile() || (info.mode & 0o077) !== 0 || (process.getuid !== undefined && info.uid !== process.getuid())
    || await realpath(dirname(database)) !== dirname(database)) {
    throw new WebConsoleError("invalid_state_database", "Web state database must be an owner-private regular file.", 409);
  }
  const connection = new DatabaseSync(database, { readOnly: true, timeout: 1_000 });
  try {
    return readAppearanceSetting(connection);
  } finally {
    connection.close();
  }
}
