import { userInfo } from "node:os";

import { activeFixtureAccountScope } from "./fixture-account-home.js";

/**
 * Persistent service artifacts belong to the logged-in OS account, not an
 * ambient HOME override that may differ between shells or launchd invocations.
 * The only exception is the strictly validated internal fixture account home
 * (see fixture-account-home.ts), which refuses rather than falls back.
 */
export function accountHomeDirectory(): string {
  return activeFixtureAccountScope()?.home ?? userInfo().homedir;
}
