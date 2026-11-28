import { AssistantRuntimeProvider, useLocalRuntime } from "@assistant-ui/react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { commands, page } from "@vitest/browser/context";
import { afterEach, expect, it, vi } from "vitest";

import { api } from "../../api";
import { resetHostUpdateState } from "../../host-update";
import { NotificationsProvider } from "../../notifications";
import { availableNightly, checkFailed, upToDate, view } from "../../test/host-update-fixtures";
import type { HostUpdateStatus } from "../../types";
import { Dashboard } from "../dashboard/Dashboard";
import { HostUpdatesScreen } from "./HostUpdatesScreen";
import "../../styles.css";

vi.mock("../../console-store", async () => import("../../test/capability-console-store"));

const screenshots = import.meta.env.VITE_HOST_UPDATE_SHOTS as string | undefined;

function UpdatesPreview({ layout }: { readonly layout: "split" | "stacked" }) {
  const runtime = useLocalRuntime({ async *run() { yield { content: [{ type: "text", text: "Synthetic example" }] }; } });
  return <AssistantRuntimeProvider runtime={runtime}><NotificationsProvider><div className="app-shell is-settings-open">
    <div className="dashboard-panel" aria-hidden={layout === "stacked" || undefined} inert={layout === "stacked"}><Dashboard /></div>
    <div className="chat-region" aria-hidden="true" inert />
    <div className="settings-region"><HostUpdatesScreen layout={layout} onClose={() => undefined} /></div>
  </div></NotificationsProvider></AssistantRuntimeProvider>;
}

afterEach(async () => {
  cleanup(); resetHostUpdateState(); vi.restoreAllMocks();
  await commands.emulateColorScheme(null);
  await commands.emulateReducedMotion(null);
});

const cases: readonly (readonly [string, HostUpdateStatus, string])[] = [
  ["available", availableNightly, "Update available"],
  ["up-to-date", upToDate, "Up to date"],
  ["check-failed", checkFailed, "Update available"],
];

it.each(cases.flatMap(([name, status, title]) => ([[390, 844, "stacked"], [1280, 900, "split"]] as const)
  .map(([width, height, layout]) => [name, status, title, width, height, layout] as const)))(
  "lays out the %s Updates view at %ipx without horizontal overflow", async (name, status, title, width, height, layout) => {
    await page.viewport(width, height);
    await commands.emulateColorScheme("light");
    await commands.emulateReducedMotion("reduce");
    vi.spyOn(api, "hostUpdate").mockResolvedValue(view(status));
    render(<UpdatesPreview layout={layout} />);
    const heading = await screen.findByRole("heading", { name: title });
    const surface = document.querySelector<HTMLElement>(".settings-region .host-updates")!;
    await waitFor(() => { if (layout === "stacked") expect(surface.getBoundingClientRect().left).toBeCloseTo(0); });
    expect(heading).toBeVisible();
    const pane = document.querySelector<HTMLElement>(".host-update-pane")!;
    expect(pane.scrollWidth).toBeLessThanOrEqual(pane.clientWidth);
    for (const element of document.querySelectorAll<HTMLElement>(".host-update-service, .host-update-summary, .host-update-facts")) {
      expect(element.getBoundingClientRect().right).toBeLessThanOrEqual(width);
    }
    const check = screen.getByRole("button", { name: "Check now" });
    const box = check.getBoundingClientRect();
    expect(box.height).toBeGreaterThanOrEqual(32);
    if (layout === "split" && name !== "up-to-date") {
      await waitFor(() => expect(document.querySelector(".host-update-indicator")).not.toBeNull());
    }
    if (screenshots) await page.screenshot({ path: `${screenshots}/updates-${name}-${width}.png` });
  },
);
