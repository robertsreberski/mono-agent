import { commands } from "@vitest/browser/context";
import { expect, it } from "vitest";

declare module "@vitest/browser/context" {
  interface BrowserCommands {
    checkServiceWorkerHandoff(): Promise<{
      readonly controlled: boolean;
      readonly loaded: string | null;
      readonly foundWithoutNavigation: boolean;
      readonly afterPlainReload: string | null;
      readonly afterHandoff: string | null;
      readonly stillControlled: boolean;
    }>;
  }
}

// The normal browser/standalone lane intentionally has no built framework.
// Opt in after building @mono-agent/web to exercise the production boundary:
// VITE_SERVER_SW_HANDOFF=1 pnpm run test:browser -- ServiceWorkerHandoff
it.skipIf(import.meta.env.VITE_SERVER_SW_HANDOFF !== "1" || !navigator.userAgent.includes("Chrome"))(
  "an open console picks up a replaced console's build without a hard reload",
  async () => {
    const result = await commands.checkServiceWorkerHandoff();

    // An installed console: the page is answered by its service worker.
    expect(result.controlled).toBe(true);
    expect(result.loaded).toBe("old");
    // The console was replaced under the open page, and the page found the
    // new worker without being navigated anywhere.
    expect(result.foundWithoutNavigation).toBe(true);
    // Why a hard reload used to be the only way out: an ordinary reload is
    // answered by the old worker, from its precache.
    expect(result.afterPlainReload).toBe("old");
    // "Reload now" hands over to the new worker, which serves the new shell.
    expect(result.afterHandoff).toBe("latest");
    expect(result.stillControlled).toBe(true);
  },
  90_000,
);
