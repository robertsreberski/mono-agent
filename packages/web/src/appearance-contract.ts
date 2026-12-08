/** Curated console themes accepted by the server, CLI, and browser client. */
export const WEB_THEMES = ["evergreen", "ocean", "plum", "terracotta"] as const;
export type WebTheme = (typeof WEB_THEMES)[number];
export const DEFAULT_WEB_THEME: WebTheme = "evergreen";
/** Canonical upper bound on the operator-chosen console label. */
export const WEB_CONSOLE_NAME_MAX_CHARACTERS = 80;
