import { AssistantRuntimeProvider, useLocalRuntime } from "@assistant-ui/react";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page } from "@vitest/browser/context";
import { afterEach, describe, expect, it, vi } from "vitest";

import { api, ApiError } from "../../api";
import { resetHostUpdateState } from "../../host-update";
import { NotificationsProvider } from "../../notifications";
import {
  applyAvailable, applyCurrent, applyFailed, applyRestarting, applySucceeded, availableNightly, checkFailed, firstMove, firstMoveBlocked, firstMoveCandidate,
  fleetNightly, fleetOperation, fleetUpToDate, moveInterrupted, moveSucceeded, npmStable, readinessBlocked, readinessManyServices, resumeMove, stableNotes, stableReleases,
  systemdAvailable, upToDate, view,
} from "../../test/host-update-fixtures";
import type { HostUpdateOperation, HostUpdateStatus } from "../../types";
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
    expect(within(dialog).getByText(/disconnect briefly while the console restarts/u)).toBeVisible();
    expect(within(dialog).queryByText(/10 seconds/u)).toBeNull();
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus());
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

const moveScreenshots = import.meta.env.VITE_HOST_MOVE_SHOTS as string | undefined;
const occupied = "The managed clone's checkout location on the host is occupied, so a move cannot start. "
  + "Inspect it on the host and move it aside (mono-agent update status there names it), then check again.";
const repair = "The move cannot resume until atlas is repaired on the host: a definition write was interrupted while the move had it stopped. "
  + "Run mono-agent update status on the host for the steps.";

it.each([[390, 844, "stacked"], [1280, 900, "split"]] as const)(
  "shows every state of an npm host's move to the managed clone in Settings Updates (%ipx)", async (width, height, layout) => {
    await page.viewport(width, height);
    await commands.emulateColorScheme("light");
    await commands.emulateReducedMotion("reduce");
    /** Bring the state's own element into view (the stacked layout scrolls), then capture. */
    const capture = async (name: string, focus: Element) => {
      focus.scrollIntoView({ block: "center" });
      const content = document.querySelector<HTMLElement>('.settings-page[data-leaf="updates"] .settings-content')!;
      expect(content.scrollWidth).toBeLessThanOrEqual(content.clientWidth);
      if (moveScreenshots) await page.screenshot({ path: `${moveScreenshots}/move-${name}-${width}.png` });
    };
    const fresh = (status: HostUpdateStatus, operation: HostUpdateOperation | null) => {
      cleanup();
      resetHostUpdateState();
      vi.spyOn(api, "hostUpdate").mockResolvedValue(view(status));
      vi.spyOn(api, "hostUpdateOperation").mockResolvedValue({ operation });
      render(<UpdatesPreview layout={layout} productionSettings />);
    };
    vi.spyOn(api, "managedSettingsStatus").mockResolvedValue(null);

    // 1. The first-move offer, then its confirmation with the disk, time and interruption warning.
    let restarting = false;
    const status = vi.spyOn(api, "hostUpdate").mockResolvedValue(view(firstMove));
    const progress = vi.spyOn(api, "hostUpdateOperation").mockResolvedValue({ operation: null });
    const creating: HostUpdateOperation = {
      operationId: moveInterrupted.operationId, kind: "move", target: moveInterrupted.target, updatedAt: new Date().toISOString(),
      revision: `${moveInterrupted.updatedAt}#3`, stage: "creating-clone", result: "active",
      services: moveInterrupted.services.map((row) => ({ ...row, state: "pending" })),
    };
    vi.spyOn(api, "applyHostUpdate").mockImplementation(async () => {
      progress.mockImplementation(async () => {
        if (restarting) throw new ApiError("Temporary outage", 503);
        return { operation: creating };
      });
      return { result: "accepted", operationId: creating.operationId };
    });
    render(<UpdatesPreview layout={layout} productionSettings />);
    const move = page.getByRole("button", { name: "Move to managed clone", exact: true });
    await expect.element(move).toBeEnabled();
    expect(screen.getByRole("heading", { name: "Nightly move candidate" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Update atlas" })).toBeNull();
    await capture("first-move-offer", screen.getByText(/Nightly runs from a managed clone of the trusted source/u));
    await move.click();
    const dialog = await screen.findByRole("alertdialog", { name: "Move to the managed clone?" });
    expect(within(dialog).getByText(/about 4 GB of free disk space and can take 10–30 minutes/u)).toBeVisible();
    expect(within(dialog).getByText(/busy agents are interrupted, and the web console restarts last/u)).toBeVisible();
    await capture("confirm", dialog);

    // 2. In progress (creating the clone), then reconnecting while the console restarts on the clone.
    await page.getByRole("button", { name: "Confirm move" }).click();
    const creatingHeading = await screen.findByRole("heading", { name: "Creating the managed clone…" });
    await capture("in-progress", creatingHeading);
    progress.mockImplementation(async () => {
      if (restarting) throw new ApiError("Temporary outage", 503);
      return { operation: { ...creating, stage: "restarting-console", services: [{ ...creating.services[0]!, state: "new" }, { ...creating.services[1]!, state: "restarting" }] } };
    });
    const reconnecting = await screen.findByRole("heading", { name: "Console restarting — reconnecting…" }, { timeout: 5_000 });
    restarting = true;
    status.mockRejectedValue(new ApiError("Temporary outage", 503));
    const reads = progress.mock.calls.length;
    await waitFor(() => expect(progress.mock.calls.length).toBeGreaterThan(reads), { timeout: 4_000 });
    expect(screen.getByRole("heading", { name: "Console restarting — reconnecting…" })).toBeVisible();
    await capture("reconnecting", reconnecting);

    // 3. Success: the console now reports the managed clone and names its CLI.
    status.mockResolvedValue(view({ ...applyCurrent, channelSource: "policy", enrollment: "enrolled", install: { ...applyCurrent.install, sourceKind: "updater-managed-clone" } }));
    progress.mockResolvedValue({ operation: { ...moveSucceeded, updatedAt: new Date().toISOString() } });
    expect(await screen.findByRole("heading", { name: "Moved to the managed clone" }, { timeout: 5_000 })).toBeVisible();
    const command = await screen.findByText('node "$HOME/.mono-agent/updates/source/repo/packages/app/dist/cli.js"');
    await capture("success-clone-cli", command.closest("p")!);

    // 4. An interrupted move with Resume.
    fresh(resumeMove, moveInterrupted);
    const resume = page.getByRole("button", { name: "Resume move", exact: true });
    await expect.element(resume).toBeEnabled();
    expect(await screen.findByRole("heading", { name: "Move interrupted" })).toBeVisible();
    await capture("interrupted-resume", screen.getByRole("heading", { name: "Move not finished" }));

    // 5. A member that needs repair on the host: no resume.
    fresh({ ...resumeMove, apply: { available: false, reasons: [{ code: "move_repair_required", message: repair }], mode: "resume" } },
      { ...moveInterrupted, services: [{ ...moveInterrupted.services[0]!, state: "needs-repair" }, moveInterrupted.services[1]!] });
    const needsRepair = await screen.findByText("Needs repair on the host");
    expect(await screen.findByText(/until atlas is repaired on the host/u)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Resume move" })?.hasAttribute("disabled") ?? true).toBe(true);
    expect(screen.getByRole("heading", { name: "Move needs repair" })).toBeVisible();
    expect(screen.getByText(/Repair the service marked below on the host, then resume/u)).toBeVisible();
    expect(screen.queryByText(/Resume it to finish/u)).toBeNull();
    await capture("needs-repair", needsRepair);

    // 6. The move location is occupied: no offer, the cleanup to do on the host.
    fresh({ ...firstMove, apply: { available: false, reasons: [{ code: "move_location_occupied", message: occupied }] } }, null);
    const blocked = await screen.findByText(occupied);
    expect(screen.queryByRole("button", { name: "Move to managed clone" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Move blocked" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Cannot compare" })).toBeNull();
    await capture("location-occupied", blocked);

    // 7. npm on stable with a newer release: check-only, with the npm command.
    fresh({ ...stableNotes, services: npmStable.services, allowConsoleApply: true, apply: npmStable.apply }, null);
    expect(await screen.findByRole("heading", { name: "Update available" })).toBeVisible();
    expect(await screen.findByText("Use npm to install stable updates for this installation.")).toBeVisible();
    const npm = screen.getByText("npm install -g @mono-agent/app@latest");
    expect(screen.queryByRole("button", { name: /Move to managed clone|Update all/u })).toBeNull();
    await capture("npm-stable-check-only", npm.closest("p")!);
  }, 30_000,
);

/**
 * Readiness (synthetic states, fictional services): every blocker with the
 * services it names and its next step, a first move as a candidate with what
 * stays unverified, and a ready update. Both panels: the standalone Updates
 * view and the Settings → Console → Updates leaf.
 */
it.each([[390, 844, "stacked"], [1280, 900, "split"]] as const)(
  "shows readiness before Update or Move in both update panels (%ipx)", async (width, height, layout) => {
    await page.viewport(width, height);
    await commands.emulateColorScheme("light");
    await commands.emulateReducedMotion("reduce");
    vi.spyOn(api, "managedSettingsStatus").mockResolvedValue(null);
    vi.spyOn(api, "hostUpdateOperation").mockResolvedValue({ operation: null });
    const status = vi.spyOn(api, "hostUpdate");
    const show = async (state: HostUpdateStatus, productionSettings: boolean) => {
      cleanup();
      resetHostUpdateState();
      status.mockResolvedValue(view(state));
      render(<UpdatesPreview layout={layout} productionSettings={productionSettings} />);
    };
    const capture = async (name: string, focus: Element, end?: Element) => {
      // The summary panel heads the pane: show it from the top, with what follows it
      // (or, for a long list, scrolled so its end is in view).
      for (let element: Element | null = focus; element !== null; element = element.parentElement) element.scrollTop = 0;
      end?.scrollIntoView({ block: "end" });
      const pane = document.querySelector<HTMLElement>(".host-update-pane")!;
      expect(pane.scrollWidth).toBeLessThanOrEqual(pane.clientWidth);
      for (const element of document.querySelectorAll<HTMLElement>(".host-update-blocker, .host-update-summary")) {
        expect(element.getBoundingClientRect().right).toBeLessThanOrEqual(width);
      }
      if (screenshots) await page.screenshot({ path: `${screenshots}/readiness-${name}-${width}.png` });
    };
    for (const productionSettings of [false, true]) {
      // 1. Several blockers at once: each names its services and the next step; no Update.
      await show(readinessBlocked, productionSettings);
      expect(await screen.findByRole("heading", { name: "Update blocked" })).toBeVisible();
      const blockers = screen.getByRole("region", { name: "Before updating" });
      for (const reason of readinessBlocked.apply.reasons) {
        expect(within(blockers).getByText(reason.message)).toBeVisible();
        expect(within(blockers).getByText(`Next: ${reason.remedy!}`)).toBeVisible();
      }
      expect(within(blockers).getByText("comet")).toBeVisible();
      expect(screen.queryByRole("button", { name: "Update all" })).toBeNull();
      if (productionSettings) await capture("multiple-blockers", screen.getByRole("heading", { name: "Update blocked" }));

      // 2. The move blocked by an orphaned controller and an occupied location.
      await show(firstMoveBlocked, productionSettings);
      expect(await screen.findByRole("heading", { name: "Move blocked" })).toBeVisible();
      expect(within(screen.getByRole("region", { name: "Before the move can start" })).getByText("The host could not verify the full service roster.")).toBeVisible();
      expect(screen.queryByRole("button", { name: "Move to managed clone" })).toBeNull();
      if (productionSettings) await capture("first-move-blocked", screen.getByRole("heading", { name: "Move blocked" }));

      // 3. A first move with no blocker: a candidate, with what is verified only when it runs.
      await show(firstMoveCandidate, productionSettings);
      expect(await screen.findByRole("heading", { name: "Nightly move candidate" })).toBeVisible();
      expect(screen.getByRole("region", { name: "Checked only when the move runs" })).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Move to managed clone", exact: true })).toBeEnabled();
      if (productionSettings) await capture("first-move-candidate", screen.getByRole("heading", { name: "Nightly move candidate" }));

      // 4. Ready: no blocker, the build tool known, Update all enabled.
      await show({ ...applyAvailable, apply: { ...applyAvailable.apply, mode: "update", buildTool: { source: "private", version: "11.18.0" } } }, productionSettings);
      expect(await screen.findByRole("heading", { name: "Update available" })).toBeVisible();
      // The build tool is one of the install's facts, one disclosure away.
      const details = document.querySelector<HTMLDetailsElement>("details.host-update-install")!;
      expect(details.open).toBe(false);
      details.querySelector("summary")!.click();
      expect(screen.getByText("pnpm 11.18.0 (the updater's verified copy)")).toBeVisible();
      expect(screen.queryByRole("region", { name: "Before updating" })).toBeNull();
      await expect.element(page.getByRole("button", { name: "Update all", exact: true })).toBeEnabled();
      if (productionSettings) await capture("ready", screen.getByRole("heading", { name: "Update available" }));

      // 5. One blocker naming many services: the first few, then how many more (never silently cut); it fits the width.
      await show(readinessManyServices, productionSettings);
      expect(await screen.findByRole("heading", { name: "Update blocked" })).toBeVisible();
      const services = screen.getByRole("list", { name: "Affected services" });
      expect(within(services).getAllByRole("listitem")).toHaveLength(13);
      const more = within(services).getByText(/^and 28 more;/u);
      expect(more).toBeVisible();
      expect(screen.getByText(/Found by the host's checks/u)).toBeVisible();
      if (productionSettings) await capture("long-list-blocked", screen.getByRole("heading", { name: "Update blocked" }), screen.getByText(/Found by the host's checks/u));

      // 6. A contradictory payload (available, but with reasons) never enables Update all.
      await show({ ...readinessBlocked, apply: { ...readinessBlocked.apply, available: true } }, productionSettings);
      expect(await screen.findByRole("heading", { name: "Update blocked" })).toBeVisible();
      expect(screen.queryByRole("button", { name: "Update all" })).toBeNull();
    }
  }, 30_000,
);

declare module "@vitest/browser/context" { interface BrowserCommands { prepareHostUpdateScreenshots(): Promise<void> } }

/**
 * The overview and every progress state of a fictional 17-agent host, at
 * phone and desktop widths, light and (for the overview and one running
 * state) dark. Opt-in screenshots: VITE_HOST_UPDATE_SHOTS (overview) and
 * VITE_HOST_APPLY_SHOTS (progress).
 */
describe("premium overview and progress", () => {
  const capturing = screenshots !== undefined || applyScreenshots !== undefined;
  /** A tall frame when capturing whole pages; the ordinary viewports otherwise. */
  const frame = async (width: number) => {
    if (capturing) {
      await commands.prepareHostUpdateScreenshots();
      await page.viewport(width, width === 390 ? 1700 : 1500);
    } else await page.viewport(width, width === 390 ? 844 : 900);
  };
  const layoutFor = (width: number): "stacked" | "split" => (width === 390 ? "stacked" : "split");
  /** No horizontal overflow, every control at least 44px tall on a phone. */
  const checkGeometry = (width: number) => {
    const content = document.querySelector<HTMLElement>('.settings-page[data-leaf="updates"] .settings-content') ?? document.querySelector<HTMLElement>(".host-update-pane")!;
    expect(content.scrollWidth).toBeLessThanOrEqual(content.clientWidth);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    for (const element of document.querySelectorAll<HTMLElement>(".host-update-pane > *, .host-update-service, .host-update-progress li, .host-update-stat")) {
      expect(element.getBoundingClientRect().right).toBeLessThanOrEqual(width + 0.5);
    }
    // Rows stay compact: name, state and build on one or two lines.
    for (const row of document.querySelectorAll<HTMLElement>(".host-update-service")) {
      expect(row.getBoundingClientRect().height, row.textContent ?? "").toBeLessThanOrEqual(width === 390 ? 96 : 72);
    }
    if (width === 390) {
      for (const control of document.querySelectorAll<HTMLElement>(".host-update-pane button, .host-update-pane summary")) {
        if (control.getClientRects().length === 0) continue;
        expect(control.getBoundingClientRect().height, control.textContent ?? "").toBeGreaterThanOrEqual(44);
      }
    }
  };
  const shoot = async (directory: string | undefined, name: string) => {
    if (directory === undefined) return;
    const content = document.querySelector<HTMLElement>('.settings-page[data-leaf="updates"] .settings-content');
    if (content !== null) content.scrollTop = 0;
    await page.screenshot({ path: `${directory}/${name}.png` });
  };
  const mount = (status: HostUpdateStatus, operation: HostUpdateOperation | null) => {
    vi.spyOn(api, "managedSettingsStatus").mockResolvedValue(null);
    const hostUpdate = vi.spyOn(api, "hostUpdate").mockResolvedValue(view(status));
    const progress = vi.spyOn(api, "hostUpdateOperation").mockResolvedValue({ operation });
    return { hostUpdate, progress };
  };

  it.each([390, 1440])("shows the Linux update offer with manual steps at %ipx", async (width) => {
    await frame(width);
    await commands.emulateColorScheme("light");
    await commands.emulateReducedMotion("reduce");
    mount(systemdAvailable, null);
    render(<UpdatesPreview productionSettings layout={layoutFor(width)} />);
    expect(await screen.findByRole("heading", { name: "Update available" })).toBeVisible();
    expect(screen.getByText(systemdAvailable.apply.reasons[0]!.remedy!)).toBeVisible();
    expect(screen.getByRole("button", { name: "Check now" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Update all" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Before updating" })).toBeNull();
    checkGeometry(width);
    await shoot(screenshots, `linux-manual-update-${width}`);
  });

  it.each([
    ["available-nightly", fleetNightly, "Update available"], ["available-stable", stableReleases, "Update available"], ["up-to-date", fleetUpToDate, "Up to date"],
  ] as const)("shows the %s overview at a glance at 390 and 1280px", async (name, status, title) => {
    for (const width of [390, 1280]) {
      for (const scheme of name === "available-nightly" ? ["light", "dark"] as const : ["light"] as const) {
        cleanup(); resetHostUpdateState();
        await frame(width);
        await commands.emulateColorScheme(scheme);
        await commands.emulateReducedMotion("reduce");
        mount(status, null);
        render(<UpdatesPreview layout={layoutFor(width)} productionSettings />);
        expect(await screen.findByRole("heading", { name: title })).toBeVisible();
        const stats = screen.getByRole("region", { name: "Update statistics" });
        // Agents only: 16 running owned agents, the console never counted.
        expect(within(stats).getByText(status === fleetUpToDate ? "16 / 16" : "2 / 16")).toBeVisible();
        const agents = screen.getByRole("region", { name: "Agents" });
        expect(within(agents).queryByText("Web console")).toBeNull();
        expect(within(agents).getByText("juniper")).toBeVisible();
        const consoleCard = screen.getByRole("region", { name: "Web console" });
        expect(within(consoleCard).getAllByText("Web console").length).toBeGreaterThan(0);
        if (status !== fleetUpToDate) expect(within(consoleCard).getByRole("button", { name: "Update Web console" })).toBeVisible();
        else expect(within(consoleCard).getByText("On target")).toBeVisible();
        if (status !== fleetUpToDate) {
          const whatsNew = screen.getByRole("region", { name: "What’s new" });
          expect(within(whatsNew).getAllByRole("listitem").length).toBeGreaterThan(1);
          expect(screen.getByText(status === stableReleases ? "142 commits · 4 releases behind" : "23 commits · 1 release behind")).toBeVisible();
          await waitFor(() => expect(screen.getByRole("button", { name: "Update all" })).toBeEnabled());
        } else {
          expect(screen.getByText("Everything is up to date.")).toBeVisible();
          expect(screen.queryByRole("region", { name: "What’s new" })).toBeNull();
        }
        checkGeometry(width);
        await shoot(screenshots, `overview-${name}-${String(width)}-${scheme}`);
      }
    }
  }, 30_000);

  it.each(["building", "preflight-detail", "preflight", "agents", "console", "older-host"] as const)(
    "shows the %s moment of a running update with real progress at 390 and 1280px", async (moment) => {
      for (const width of [390, 1280]) {
        for (const scheme of moment === "agents" ? ["light", "dark"] as const : ["light"] as const) {
          cleanup(); resetHostUpdateState();
          await frame(width);
          await commands.emulateColorScheme(scheme);
          await commands.emulateReducedMotion("reduce");
          const operation = fleetOperation(moment);
          const { hostUpdate, progress } = mount(fleetNightly, operation);
          render(<UpdatesPreview layout={layoutFor(width)} productionSettings />);
          const region = await screen.findByRole("region", { name: "Update progress" });
          if (moment === "older-host") {
            // An older host sends no segments: today's coarse view, no bar.
            expect(within(region).getByRole("heading", { name: "Restarting services…" })).toBeVisible();
            expect(within(region).queryByRole("progressbar")).toBeNull();
          } else {
            const bar = within(region).getByRole("progressbar", { name: "Overall progress" });
            const value = Number(bar.getAttribute("aria-valuenow"));
            expect(value).toBeGreaterThan(0);
            expect(value).toBeLessThan(100);
            // Indeterminate checks: the value is the work already done, and the text says the services are being checked.
            expect(bar.getAttribute("aria-valuetext")).toEqual(moment === "preflight" ? `Checking services — ${String(value)}% of the update done` : expect.stringMatching(/^\d+% · /u));
          }
          if (moment === "building") expect(within(region).getByText("Installing dependencies · step 4 of 6")).toBeVisible();
          if (moment === "preflight-detail") expect(within(region).getByText("Validating agent folders · 8 of 14")).toBeVisible();
          if (moment === "preflight") {
            expect(within(region).getByRole("heading", { name: "Checking services before restarting…" })).toBeVisible();
            expect(within(region).getByText(/checks every service and prepares the new runtime before anything stops/u)).toBeVisible();
            // Indeterminate without detail, and still under reduced motion.
            const indeterminate = region.querySelector<HTMLElement>(".host-update-bar-segment[data-indeterminate]")!;
            expect(getComputedStyle(indeterminate, "::after").animationName).toBe("none");
          }
          if (moment === "agents") {
            expect(within(region).getByText("7 of 14 updated")).toBeVisible();
            const current = region.querySelector<HTMLElement>('.host-update-run-list li[aria-current="step"]')!;
            expect(current).toHaveTextContent("kestrel");
            expect(within(current).getByText("Waiting for it to report ready")).toBeVisible();
            expect(region.querySelectorAll('.host-update-run-list li[aria-current="step"]')).toHaveLength(1);
            // The live region names the phase once; elapsed ticks never reach it.
            const live = document.querySelector<HTMLElement>('[aria-live="polite"]')!;
            await waitFor(() => expect(live).toHaveTextContent("Update: restarting agents."));
            if (width === 1280 && scheme === "light") {
              await new Promise((resolve) => { setTimeout(resolve, 2_200); });
              expect(live).toHaveTextContent(/^Update: restarting agents\.$/u);
            }
            expect(live.closest('[role="status"]')).toBeNull();
          }
          if (moment === "console") {
            expect(within(region).getByText("Starting the new console")).toBeVisible();
            hostUpdate.mockRejectedValue(new ApiError("Temporary outage", 503));
            progress.mockRejectedValue(new TypeError("Failed to fetch"));
            await waitFor(() => expect(within(region).getByText(/lost its connection while the console restarts/u)).toBeVisible(), { timeout: 4_000 });
            expect(within(region).getByRole("heading", { name: "Console restarting — reconnecting…" })).toBeVisible();
          }
          // The console is shown on its own, never in the agent list.
          const agentList = region.querySelector(".host-update-run-list")!;
          expect(within(agentList as HTMLElement).queryByText("Web console")).toBeNull();
          checkGeometry(width);
          await shoot(applyScreenshots, `progress-${moment}-${String(width)}-${scheme}`);
        }
      }
    }, 30_000,
  );

  it("ends an interrupted update with nothing still current or moving at 390 and 1280px", async () => {
    for (const width of [390, 1280]) {
      cleanup(); resetHostUpdateState();
      await frame(width);
      await commands.emulateColorScheme("light");
      // Motion allowed: an ended operation still has nothing animating.
      await commands.emulateReducedMotion("no-preference");
      const { progress } = mount(fleetNightly, fleetOperation("agents"));
      render(<UpdatesPreview layout={layoutFor(width)} productionSettings />);
      await screen.findByRole("heading", { name: "Restarting agents…" });
      progress.mockResolvedValue({ operation: fleetOperation("interrupted") });
      const region = screen.getByRole("region", { name: "Update progress" });
      expect(await within(region).findByRole("heading", { name: "Update interrupted" }, { timeout: 4_000 })).toBeVisible();
      expect(region.querySelectorAll("[aria-current]")).toHaveLength(0);
      expect(region.querySelector(".is-current")).toBeNull();
      expect(region.querySelector(".host-update-bar-segment[data-indeterminate]")).toBeNull();
      const agents = region.querySelector<HTMLElement>('.host-update-phases li[data-state="failed"]')!;
      expect(agents).toHaveTextContent(/Agents, stopped|Agents, failed/u);
      // The agent it was restarting: stopped there, with no spinner.
      const stopped = region.querySelector<HTMLElement>('.host-update-run-list li[data-state="interrupted"]')!;
      expect(stopped).toHaveTextContent("kestrel");
      expect(within(stopped).getByText("Stopped while restarting")).toBeVisible();
      expect(getComputedStyle(stopped.querySelector(".host-update-run-icon")!).animationName).toBe("none");
      expect(within(region).getByText("7 of 14 updated")).toBeVisible();
      await waitFor(() => expect(document.querySelector('[aria-live="polite"]')).toHaveTextContent("Update interrupted."));
      checkGeometry(width);
      await shoot(applyScreenshots, `progress-interrupted-${String(width)}-light`);
    }
    // An older host may still call the part it stopped in active: shown stopped, never current.
    cleanup(); resetHostUpdateState();
    const older = fleetOperation("interrupted");
    const { progress } = mount(fleetNightly, fleetOperation("agents"));
    render(<UpdatesPreview layout="split" productionSettings />);
    await screen.findByRole("heading", { name: "Restarting agents…" });
    progress.mockResolvedValue({ operation: { ...older, progress: { ...older.progress!, segments: older.progress!.segments.map((segment) => (segment.id === "agents" ? { ...segment, state: "active" as const } : segment)) } } });
    const region = screen.getByRole("region", { name: "Update progress" });
    await within(region).findByRole("heading", { name: "Update interrupted" }, { timeout: 4_000 });
    expect(region.querySelectorAll("[aria-current]")).toHaveLength(0);
    expect(region.querySelector('.host-update-phases li[data-state="active"]')).toBeNull();
    expect(within(region).getByText(", stopped")).toBeInTheDocument();
  }, 30_000);

  it.each([[[]], [[{ id: "teleport", state: "active", completed: 1, total: 2 }]]] as const)(
    "falls back to the coarse stage when no segment is usable: %j", async (segments) => {
      cleanup(); resetHostUpdateState();
      await page.viewport(1280, 900);
      const building = fleetOperation("building");
      mount(fleetNightly, { ...building, progress: { ...building.progress!, phase: "agents", segments: segments as never } });
      render(<UpdatesPreview layout="split" productionSettings />);
      const region = await screen.findByRole("region", { name: "Update progress" });
      expect(await within(region).findByRole("heading", { name: "Building the target…" })).toBeVisible();
      expect(within(region).queryByRole("progressbar")).toBeNull();
    },
  );

  it.each(["succeeded", "console-failed"] as const)("ends the followed update with its %s result at 390 and 1280px", async (moment) => {
    for (const width of [390, 1280]) {
      cleanup(); resetHostUpdateState();
      await frame(width);
      await commands.emulateColorScheme("light");
      await commands.emulateReducedMotion("reduce");
      const { progress } = mount(fleetNightly, fleetOperation("console"));
      render(<UpdatesPreview layout={layoutFor(width)} productionSettings />);
      await screen.findByRole("heading", { name: "Console restarting — reconnecting…" });
      progress.mockResolvedValue({ operation: fleetOperation(moment) });
      const region = screen.getByRole("region", { name: "Update progress" });
      if (moment === "succeeded") {
        expect(await within(region).findByRole("heading", { name: "Update succeeded" }, { timeout: 4_000 })).toBeVisible();
        expect(within(region).getByText("14 agents and the console now run the new build.")).toBeVisible();
        expect(within(region).getByText(/took 6m 3\ds/u)).toBeVisible();
      } else {
        expect(await within(region).findByRole("heading", { name: "Update failed" }, { timeout: 4_000 })).toBeVisible();
        expect(within(region).getByText("The web console did not come back on the new build.")).toBeVisible();
        expect(within(region.querySelector(".host-update-run-console") as HTMLElement).getByText("Failed")).toBeVisible();
      }
      await waitFor(() => expect(document.querySelector('[aria-live="polite"]')).toHaveTextContent(moment === "succeeded" ? "Update succeeded." : "Update failed."));
      checkGeometry(width);
      await shoot(applyScreenshots, `progress-${moment}-${String(width)}-light`);
    }
  }, 30_000);
});
