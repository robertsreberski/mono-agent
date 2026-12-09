import { AssistantRuntimeProvider, useLocalRuntime } from "@assistant-ui/react";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page } from "@vitest/browser/context";
import { afterEach, expect, it, vi } from "vitest";

import { api, ApiError } from "../../api";
import { resetHostUpdateState } from "../../host-update";
import { NotificationsProvider } from "../../notifications";
import { applyAvailable, applyCurrent, applyFailed, applyRestarting, applySucceeded, availableNightly, checkFailed, upToDate, view } from "../../test/host-update-fixtures";
import type { HostUpdateStatus } from "../../types";
import { AgentSettingsScreen } from "../agent-settings/AgentSettingsScreen";
import { Dashboard } from "../dashboard/Dashboard";
import { HostUpdatesScreen } from "./HostUpdatesScreen";
import "../../styles.css";

vi.mock("../../console-store", async () => import("../../test/capability-console-store"));

const screenshots = import.meta.env.VITE_HOST_UPDATE_SHOTS as string | undefined;

function UpdatesPreview({ layout, productionSettings = false }: { readonly layout: "split" | "stacked"; readonly productionSettings?: boolean }) {
  const runtime = useLocalRuntime({ async *run() { yield { content: [{ type: "text", text: "Synthetic example" }] }; } });
  return <AssistantRuntimeProvider runtime={runtime}><NotificationsProvider><div className="app-shell is-settings-open">
    <div className="dashboard-panel" aria-hidden={layout === "stacked" || undefined} inert={layout === "stacked"}><Dashboard /></div>
    <div className="chat-region" aria-hidden="true" inert />
    <div className="settings-region">{productionSettings
      ? <AgentSettingsScreen section="updates" layout={layout} onClose={() => undefined} onNotice={() => undefined} />
      : <HostUpdatesScreen layout={layout} onClose={() => undefined} />}</div>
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

const applyScreenshots = import.meta.env.VITE_HOST_APPLY_SHOTS as string | undefined;

it.each([[390, 844, "stacked"], [1280, 900, "split"]] as const)(
  "confirms, follows the journal across a simulated console restart and reattaches after remount (%ipx)", async (width, height, layout) => {
    await page.viewport(width, height);
    await commands.emulateColorScheme("light");
    await commands.emulateReducedMotion("reduce");
    const capture = async (moment: string) => {
      if (applyScreenshots) await page.screenshot({ path: `${applyScreenshots}/apply-${moment}-${width}.png` });
    };
    // Current Settings reads this endpoint alongside host status; nothing in
    // the screenshot fixture owns a managed agent settings operation.
    vi.spyOn(api, "managedSettingsStatus").mockResolvedValue(null);
    let restarting = false;
    const status = vi.spyOn(api, "hostUpdate").mockResolvedValue(view(applyAvailable));
    const progress = vi.spyOn(api, "hostUpdateOperation").mockResolvedValue({ operation: null });
    const apply = vi.spyOn(api, "applyHostUpdate").mockImplementation(async () => {
      progress.mockImplementation(async () => {
        if (restarting) throw new ApiError("Temporary outage", 503);
        return { operation: applyRestarting };
      });
      return { result: "accepted", operationId: applyRestarting.operationId };
    });
    const rendered = render(<UpdatesPreview layout={layout} productionSettings />);
    const update = page.getByRole("button", { name: "Update all", exact: true });
    expect(await screen.findByRole("heading", { name: "Updates", level: 1 })).toBeVisible();
    await expect.element(update).toBeEnabled();
    expect(screen.getByRole("button", { name: "Update atlas" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Update Web console" })).toBeEnabled();
    const consoleRow = screen.getByRole("button", { name: "Update Web console" }).closest(".settings-row")!;
    expect(consoleRow.querySelector(".settings-row-title")).toHaveTextContent("Web console");
    const content = document.querySelector<HTMLElement>('.settings-page[data-leaf="updates"] .settings-content')!;
    expect(content.scrollWidth).toBeLessThanOrEqual(content.clientWidth);
    if (width === 390) {
      expect(screen.getByRole("button", { name: "Update all" }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
      expect(screen.getByRole("button", { name: "Update Web console" }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    }
    await capture("available");
    await update.click();
    const dialog = await screen.findByRole("alertdialog", { name: "Update all services?" });
    expect(within(dialog).getByText(/Busy agents being restarted will be interrupted/u)).toBeVisible();
    expect(within(dialog).getByText(/disconnect for about 10 seconds/u)).toBeVisible();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(apply).not.toHaveBeenCalled();
    await capture("confirm");
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    expect(apply).not.toHaveBeenCalled();
    await update.click();
    await page.getByRole("button", { name: "Confirm update all" }).click();
    expect(apply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ confirmed: true, selection: { all: true } }), expect.any(AbortSignal));
    const heading = await screen.findByRole("heading", { name: "Console restarting — reconnecting…" });
    expect(heading).toBeVisible();
    await waitFor(() => expect(heading).toHaveFocus());
    const operations = screen.getByRole("region", { name: "Update progress" });
    expect(within(operations).getByText("Updated")).toBeVisible();
    expect(within(operations).getByText("Restarting")).toBeVisible();
    restarting = true;
    status.mockRejectedValue(new ApiError("Temporary outage", 503));
    const reads = progress.mock.calls.length;
    await waitFor(() => expect(progress.mock.calls.length).toBeGreaterThan(reads), { timeout: 4_000 });
    expect(screen.getByRole("heading", { name: "Console restarting — reconnecting…" })).toBeVisible();
    expect(update.element()).toBeDisabled();
    await capture("reconnecting");
    status.mockResolvedValue(view(applyCurrent));
    progress.mockResolvedValue({ operation: applySucceeded });
    expect(await screen.findByRole("heading", { name: "Update succeeded" }, { timeout: 5_000 })).toBeVisible();
    await screen.findByRole("heading", { name: "Up to date" });
    await capture("success");

    // Reopening after an unavailable console needs only the latest journal,
    // not in-memory state, a remembered POST reply, or a full app reload.
    rendered.unmount();
    resetHostUpdateState();
    const failureRun = { ...applyFailed, updatedAt: new Date().toISOString(), operationId: "op-0000000000000002" };
    progress.mockResolvedValue({ operation: { ...failureRun, result: "active" } });
    const previousBuild = { state: "attested", commit: "a".repeat(40), sourceState: "clean", completedAt: new Date(Date.now() - 3_600_000).toISOString() } as const;
    status.mockResolvedValue(view({ ...applyAvailable, install: { ...applyAvailable.install, build: previousBuild } }));
    const remounted = render(<UpdatesPreview layout={layout} productionSettings />);
    expect(await screen.findByRole("heading", { name: "Restarting services…" })).toBeVisible();
    progress.mockResolvedValue({ operation: failureRun });
    expect(await screen.findByRole("heading", { name: "Update failed" }, { timeout: 4_000 })).toBeVisible();
    const failure = screen.getByRole("region", { name: "Update progress" });
    expect(within(failure).getByText("Failed")).toBeVisible();
    expect(within(failure).getByText("Not reached")).toBeVisible();
    expect(within(failure).getByText("Changed since planning — skipped")).toBeVisible();
    expect(within(failure).getByText("mono-agent update status")).toBeVisible();
    expect(within(failure).getByText(/before retrying/u)).toBeVisible();
    expect(apply).toHaveBeenCalledTimes(1);
    await capture("failure");

    remounted.unmount();
    resetHostUpdateState();
    progress.mockResolvedValue({ operation: { ...failureRun, updatedAt: new Date(Date.now() - 22 * 86_400_000).toISOString() } });
    const latest = { ...applyAvailable, target: { ...applyAvailable.target!, commit: "d".repeat(40) } };
    status.mockResolvedValue(view(latest));
    const historyRender = render(<UpdatesPreview layout={layout} productionSettings />);
    const history = await screen.findByText(/Last update failed/u);
    expect(history).toHaveTextContent("3 weeks ago");
    expect(history.closest("details")).not.toHaveAttribute("open");
    expect(screen.queryByRole("heading", { name: "Update failed" })).not.toBeInTheDocument();
    expect(screen.queryByText(/before retrying/u)).not.toBeInTheDocument();
    if (width === 1280) await capture("history");

    if (width === 390) {
      historyRender.unmount();
      resetHostUpdateState();
      progress.mockResolvedValue({ operation: null });
      status.mockResolvedValue(view(applyCurrent));
      render(<UpdatesPreview layout={layout} productionSettings />);
      expect(await screen.findByText("Everything is up to date.")).toBeVisible();
      expect(screen.queryByRole("button", { name: "Update all" })).not.toBeInTheDocument();
      await capture("up-to-date");
    }
  }, 20_000,
);
