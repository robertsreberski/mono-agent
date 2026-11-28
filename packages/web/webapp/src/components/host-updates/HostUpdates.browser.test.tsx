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
  "lays out the %s Updates view without horizontal overflow (case %#)", async (name, status, title, width, height, layout) => {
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

it.each([[390, 844, "stacked"], [1280, 900, "split"]] as const)(
  "explains an unrecorded controller at %ipx", async (width, height, layout) => {
    await page.viewport(width, height);
    await commands.emulateColorScheme("light");
    await commands.emulateReducedMotion("reduce");
    vi.spyOn(api, "hostUpdate").mockResolvedValue({ update: { state: "unsupported", reason: "controller_unrecorded" }, checking: false });
    render(<UpdatesPreview layout={layout} />);
    expect(await screen.findByText(/has not recorded which install controls it yet/u)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Check now" })).toBeNull();
    const pane = document.querySelector<HTMLElement>(".host-update-pane")!;
    expect(pane.scrollWidth).toBeLessThanOrEqual(pane.clientWidth);
    if (screenshots) await page.screenshot({ path: `${screenshots}/updates-controller-unrecorded-${width}.png` });
  },
);

it("wraps a long unbroken service name and commit subject at 390px", async () => {
  await page.viewport(390, 844);
  await commands.emulateReducedMotion("reduce");
  const long = "atlas-".repeat(4) + "x".repeat(120);
  const subject = `feat(web):${"averyveryverylongunbrokensubjectword".repeat(6)}`;
  const status: HostUpdateStatus = {
    ...availableNightly,
    changes: availableNightly.changes?.kind === "commits"
      ? { ...availableNightly.changes, commits: [{ commit: "b".repeat(40), subject }] } : availableNightly.changes,
    services: [{ ...availableNightly.services[0]!, displayName: long, ownershipReason: `controlled by ${"y".repeat(150)}` }],
  };
  vi.spyOn(api, "hostUpdate").mockResolvedValue(view(status));
  render(<UpdatesPreview layout="stacked" />);
  await screen.findByRole("heading", { name: "Update available" });
  const pane = document.querySelector<HTMLElement>(".host-update-pane")!;
  expect(pane.scrollWidth).toBeLessThanOrEqual(pane.clientWidth);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
  for (const element of document.querySelectorAll<HTMLElement>(".host-update-service, .host-update-commits li")) {
    expect(element.getBoundingClientRect().right).toBeLessThanOrEqual(390);
  }
});

it.each([[390, 844, "stacked"], [1280, 900, "split"]] as const)(
  "shows the not-confirmed state at %ipx after a host check never settles", async (width, height, layout) => {
    await page.viewport(width, height);
    await commands.emulateColorScheme("light");
    await commands.emulateReducedMotion("reduce");
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.spyOn(api, "hostUpdate").mockResolvedValue(view(availableNightly, true));
      render(<UpdatesPreview layout={layout} />);
      await screen.findByRole("button", { name: "Checking…" });
      await vi.advanceTimersByTimeAsync(3_100 * 41);
      expect(await screen.findByText(/Status not confirmed/u)).toBeVisible();
      expect(screen.getByRole("button", { name: "Refresh status" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Check now" })).toBeEnabled();
      const pane = document.querySelector<HTMLElement>(".host-update-pane")!;
      expect(pane.scrollWidth).toBeLessThanOrEqual(pane.clientWidth);
      if (screenshots) await page.screenshot({ path: `${screenshots}/updates-not-confirmed-${width}.png` });
    } finally { vi.useRealTimers(); }
  },
);

it.each([[390, 844, "stacked"], [1280, 900, "split"]] as const)(
  "shows the recoverable unavailable state at %ipx after the startup retries", async (width, height, layout) => {
    await page.viewport(width, height);
    await commands.emulateColorScheme("light");
    await commands.emulateReducedMotion("reduce");
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.spyOn(api, "hostUpdate").mockImplementation(async () => { throw Object.assign(new Error("Service unavailable"), { status: 503 }); });
      render(<UpdatesPreview layout={layout} />);
      for (let round = 0; round < 8; round += 1) await vi.advanceTimersByTimeAsync(5_100);
      expect(await screen.findByText(/Update status is unavailable right now/u)).toBeVisible();
      expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
      expect(document.querySelector(".host-update-indicator")).toBeNull();
      const pane = document.querySelector<HTMLElement>(".host-update-pane")!;
      expect(pane.scrollWidth).toBeLessThanOrEqual(pane.clientWidth);
      if (screenshots) await page.screenshot({ path: `${screenshots}/updates-unavailable-${width}.png` });
    } finally { vi.useRealTimers(); }
  },
);
