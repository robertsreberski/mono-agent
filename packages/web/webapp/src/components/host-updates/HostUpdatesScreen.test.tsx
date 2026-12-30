import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMock = vi.hoisted(() => ({ hostUpdate: vi.fn(), checkHostUpdate: vi.fn(), hostUpdateOperation: vi.fn(), applyHostUpdate: vi.fn() }));
vi.mock("../../api", async (original) => ({ ...await original<typeof import("../../api")>(), api: apiMock }));
const workerMock = vi.hoisted(() => ({ noteOwnConsoleUpdate: vi.fn() }));
vi.mock("../../service-worker-update", async (original) => ({
  ...await original<typeof import("../../service-worker-update")>(), noteOwnConsoleUpdate: workerMock.noteOwnConsoleUpdate,
}));

import fixtures from "../../../../schema/console-api.v1.fixtures.json";
import { ApiError } from "../../api";
import { resetHostUpdateState } from "../../host-update";
import type { HostUpdateState } from "../../host-update";
import { parseHostUpdateOperation, parseHostUpdateView, readinessBlockers, updateOfferState } from "../../host-update-validate";
import { updateSettingsBadge } from "../settings/settings-badges";
import {
  applyAvailable, applyCurrent, applyDisabled, applyFailed, applyRestarting, applySucceeded, availableNightly, checkFailed, firstMove, firstMoveBlocked, firstMoveCandidate,
  moveFailedTool, moveInterrupted, moveSucceeded, neverChecked, notOffered, npmStable, readinessBlocked, readinessManyServices, restartPending, resumeMove, stableNotes, systemdAvailable, upToDate, view,
} from "../../test/host-update-fixtures";
import type { HostUpdateView } from "../../types";
import { HostUpdateIndicator } from "./HostUpdateIndicator";
import { HostUpdatesScreen } from "./HostUpdatesScreen";

beforeEach(() => {
  resetHostUpdateState();
  apiMock.hostUpdate.mockReset();
  apiMock.checkHostUpdate.mockReset();
  apiMock.hostUpdateOperation.mockReset().mockResolvedValue({ operation: null });
  apiMock.applyHostUpdate.mockReset();
  workerMock.noteOwnConsoleUpdate.mockReset();
});
afterEach(() => { vi.useRealTimers(); });

/** The install's facts sit in a collapsed disclosure. */
function openInstallDetails(): void {
  for (const details of document.querySelectorAll<HTMLDetailsElement>("details.host-update-install")) details.open = true;
}

async function renderWith(next: HostUpdateView) {
  apiMock.hostUpdate.mockResolvedValue(next);
  render(<HostUpdatesScreen layout="split" onClose={() => undefined} />);
  await waitFor(() => expect(apiMock.hostUpdate).toHaveBeenCalled());
}

describe("console Updates screen", () => {
  it("shows an available nightly with commits as text and the roster grouped by ownership", async () => {
    await renderWith(view(availableNightly));
    expect(await screen.findByRole("heading", { name: "Update available" })).toBeVisible();
    expect(screen.getByText("3 new commits on main.")).toBeVisible();
    // Untrusted subjects are text, never markup.
    expect(screen.getByText("feat(web): show the <b>console</b> update view")).toBeVisible();
    expect(document.querySelector(".host-update-commits b")).toBeNull();
    expect(screen.getByText("1 more not shown.")).toBeVisible();
    // Agents and the console are separate; the console is never listed as an agent.
    const services = screen.getByRole("region", { name: "Agents" });
    expect(within(services).queryByText("Web console")).toBeNull();
    expect(within(services).getByText("Managed elsewhere")).toBeVisible();
    expect(within(services).getByText("Unknown")).toBeVisible();
    expect(within(services).getAllByText("Needs restart")).toHaveLength(1);
    expect(within(services).getByText("0.27.0")).toBeVisible();
    expect(within(screen.getByRole("region", { name: "Web console" })).getByText("Older build")).toBeVisible();
    // Installed → target at a glance; the install's facts are one disclosure away.
    expect(within(screen.getByRole("region", { name: "Update available" })).getByText("0.27.1")).toBeVisible();
    openInstallDetails();
    expect(screen.getByText("Source checkout")).toBeVisible();
    expect(screen.getByText("0.27.1 · aaaaaaaa")).toBeVisible();
    expect(screen.getByText(/On the host, use/u)).toBeVisible();
  });

  it.each(["mismatch", "invalid"] as const)("does not offer channel selection when an npm policy is %s", async (enrollment) => {
    await renderWith(view({
      ...npmStable, enrollment,
      apply: { available: false, reasons: [{ code: "policy_unusable", message: "Old advice: re-enroll with --channel" }] },
    }));
    expect(await screen.findByRole("heading", { name: enrollment === "mismatch" ? "Policy enrolls another install" : "Update policy is invalid" })).toBeVisible();
    expect(screen.getByText(enrollment === "mismatch" ? "Use the enrolled install on the host." : "Repair or remove the update policy on the host before retrying.")).toBeVisible();
    expect(screen.queryByText(/--channel|Stable updates of an npm installation/u)).not.toBeInTheDocument();
    expect(apiMock.applyHostUpdate).not.toHaveBeenCalled();
  });

  it("shows the legacy binding refresh rather than pointing to another install", async () => {
    const message = "The update policy names this checkout in the legacy form. Run `mono-agent update status --channel <stable|nightly>` from this install to refresh the binding.";
    await renderWith(view({
      ...availableNightly, enrollment: "mismatch",
      apply: { available: false, reasons: [{ code: "policy_legacy_binding", message }] },
    }));
    expect(await screen.findByRole("heading", { name: "Update policy needs a binding refresh" })).toBeVisible();
    expect(screen.getByText(message)).toBeVisible();
    expect(screen.queryByText("Use the enrolled install on the host.")).not.toBeInTheDocument();
  });

  it("prioritizes resuming the pending move over the replacement console's temporary mismatch", async () => {
    await renderWith(view({ ...resumeMove, enrollment: "mismatch" }));
    expect(await screen.findByRole("heading", { name: "Move not finished" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Policy enrolls another install" })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Resume move" })).toBeEnabled());
  });

  it("renders stable release notes as plain text", async () => {
    await renderWith(view(stableNotes));
    const notes = await screen.findByText(/Highlights/u);
    expect(notes.textContent).toContain("[link](javascript:alert(1)) stays text");
    expect(notes.querySelector("a, img")).toBeNull();
    expect(screen.getByText("Version 0.28.0 is available.")).toBeVisible();
    openInstallDetails();
    expect(screen.getByText("npm package")).toBeVisible();
  });

  it.each([
    [upToDate, "Up to date"],
    [restartPending, "Built — restart pending"],
    [neverChecked, "Not checked yet"],
    [notOffered("stable_behind_installed", "Stable v0.27.0 is behind the installed build; downgrades are never offered."), "No update offered"],
    [notOffered("dirty_build", "The installed build came from uncommitted changes; rebuild a clean checkout to compare it."), "No update offered"],
    [{ ...availableNightly, enrollment: "mismatch" as const, availability: null }, "Policy enrolls another install"],
    [{ ...availableNightly, enrollment: "invalid" as const, availability: null }, "Update policy is invalid"],
  ])("renders state %#", async (status, title) => {
    await renderWith(view(status));
    expect(await screen.findByRole("heading", { name: title })).toBeVisible();
  });

  it("keeps the last known result visible when a check failed", async () => {
    await renderWith(view(checkFailed));
    expect(await screen.findByRole("heading", { name: "Update available" })).toBeVisible();
    expect(screen.getByText(/Last check failed .*Fetching from the trusted upstream failed\. Showing the last known result\./u)).toBeVisible();
  });

  it("explains an unsupported host and an unrecorded controller", async () => {
    await renderWith({ update: { state: "unsupported", reason: "not_managed" }, checking: false });
    expect(await screen.findByText(/reported by a console running as a managed background service/u)).toBeVisible();
    expect(screen.queryByRole("button", { name: /Check now/u })).toBeNull();
  });

  it.each([
    ["source checkout", systemdAvailable, true],
    ["npm install with an available update", { ...systemdAvailable, install: firstMove.install }, true],
    ["npm install on nightly", { ...firstMove, inventory: "systemd", apply: systemdAvailable.apply }, false],
  ] as const)("shows systemd status and manual steps without a false blocker for a %s", async (_install, status, offered) => {
    const parsed = parseHostUpdateView(view(status));
    if (parsed?.update.state !== "ready") throw new Error("Expected a readable update view");
    expect(readinessBlockers(parsed.update.status)).toEqual([]);
    expect(updateOfferState(parsed.update.status)).toBe(offered ? "update-available" : "none");
    expect(updateSettingsBadge({ view: parsed, loading: false, loadError: false, requesting: false,
      checkFeedback: null, starting: false, unavailable: false }))
      .toEqual(offered ? { text: "Update available", tone: "accent" } : undefined);

    apiMock.hostUpdate.mockResolvedValue(view(status));
    render(<><HostUpdateIndicator /><HostUpdatesScreen layout="split" onClose={() => undefined} /></>);
    expect(await screen.findByRole("heading", { name: offered ? "Update available" : "Cannot compare" })).toBeVisible();
    if (offered) expect(screen.getByRole("button", { name: "Update available. Open updates" })).toBeVisible();
    else expect(screen.queryByRole("button", { name: /Open updates/u })).not.toBeInTheDocument();
    const services = screen.getByRole("region", { name: "Agents" });
    expect(within(services).getByText("atlas")).toBeVisible();
    expect(screen.getByRole("region", { name: "Web console" })).toBeVisible();
    expect(screen.getByText(systemdAvailable.apply.reasons[0]!.message)).toBeVisible();
    expect(screen.getByText(systemdAvailable.apply.reasons[0]!.remedy!)).toBeVisible();
    expect(screen.queryByText(/Resolve it, then check again/u)).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /Before updating|Move blocked/u })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^(?:Update (?:all|atlas|Web console)|Move to managed clone|Resume move)$/u })).not.toBeInTheDocument();
    expect(screen.getByText("mono-agent update status", { selector: "code" })).toBeVisible();
    expect(screen.queryByText("mono-agent update", { selector: "code" })).not.toBeInTheDocument();
    expect(apiMock.applyHostUpdate).not.toHaveBeenCalled();
  });

  it("disables Check now while a check is in flight and reports the outcome", async () => {
    let finish!: (value: unknown) => void;
    apiMock.checkHostUpdate.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    await renderWith(view(availableNightly));
    const button = await screen.findByRole("button", { name: "Check now" });
    fireEvent.click(button);
    expect(await screen.findByRole("button", { name: "Checking…" })).toBeDisabled();
    expect(screen.getByRole("heading", { name: "Checking for updates…" })).toBeVisible();
    await act(async () => { finish({ update: { state: "ready", status: checkFailed }, checking: false, checkError: checkFailed.error }); });
    expect(await screen.findByRole("button", { name: "Check now" })).toBeEnabled();
    expect(screen.getByText("Update check failed: Fetching from the trusted upstream failed.", { selector: "p" })).toBeVisible();
    expect(apiMock.checkHostUpdate).toHaveBeenCalledTimes(1);
  });

  it("shows a server-side scheduled check as in flight and polls until it settles", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    apiMock.hostUpdate.mockResolvedValueOnce(view(availableNightly, true)).mockResolvedValueOnce(view(availableNightly, true))
      .mockResolvedValue(view(upToDate));
    const { unmount } = render(<HostUpdatesScreen layout="split" onClose={() => undefined} />);
    expect(await screen.findByRole("button", { name: "Checking…" })).toBeDisabled();
    await act(async () => { await vi.advanceTimersByTimeAsync(3_100); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3_100); });
    expect(await screen.findByRole("heading", { name: "Up to date" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Check now" })).toBeEnabled();
    const settled = apiMock.hostUpdate.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(apiMock.hostUpdate.mock.calls.length).toBe(settled);
    unmount();
  });

  it("switches to a slow, unconfirmed retry after the fast polls and stops when closed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    apiMock.hostUpdate.mockResolvedValue(view(availableNightly, true));
    const { unmount } = render(<HostUpdatesScreen layout="split" onClose={() => undefined} />);
    expect(await screen.findByRole("button", { name: "Checking…" })).toBeDisabled();
    await act(async () => { await vi.advanceTimersByTimeAsync(3_100 * 41); });
    const fast = apiMock.hostUpdate.mock.calls.length;
    expect(fast).toBeLessThanOrEqual(42);
    // Not stuck on a disabled "Checking…": the status is marked unconfirmed with a manual refresh.
    expect(await screen.findByText(/Status not confirmed/u)).toBeVisible();
    expect(screen.getByRole("button", { name: "Check now" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));
    await waitFor(() => expect(apiMock.hostUpdate.mock.calls.length).toBe(fast + 1));
    await act(async () => { await vi.advanceTimersByTimeAsync(30_500); });
    expect(apiMock.hostUpdate.mock.calls.length).toBe(fast + 2);
    unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(90_000); });
    expect(apiMock.hostUpdate.mock.calls.length).toBe(fast + 2);
  });

  it("pauses polling while the tab is hidden and refreshes when it becomes visible", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    apiMock.hostUpdate.mockResolvedValue(view(availableNightly, true));
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      render(<HostUpdatesScreen layout="split" onClose={() => undefined} />);
      await screen.findByRole("button", { name: "Checking…" });
      const before = apiMock.hostUpdate.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      expect(apiMock.hostUpdate.mock.calls.length).toBe(before);
      visibility.mockReturnValue("visible");
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await vi.advanceTimersByTimeAsync(50); });
      expect(apiMock.hostUpdate.mock.calls.length).toBeGreaterThan(before);
    } finally { visibility.mockRestore(); }
  });

  it("treats a 503 as still loading, stays silent in the header and retries shortly", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    apiMock.hostUpdate.mockRejectedValueOnce(Object.assign(new Error("Service unavailable"), { status: 503 }))
      .mockResolvedValue(view(availableNightly));
    render(<><HostUpdateIndicator /><HostUpdatesScreen layout="split" onClose={() => undefined} /></>);
    await waitFor(() => expect(apiMock.hostUpdate).toHaveBeenCalled());
    expect(screen.getByText("Loading update status…")).toBeVisible();
    expect(screen.queryByText(/could not be loaded/u)).toBeNull();
    expect(screen.queryByRole("button", { name: /Open updates/u })).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_100); });
    expect(await screen.findByRole("heading", { name: "Update available" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Update available. Open updates" })).toBeVisible();
  });

  it("stops the 503 retries after six attempts and offers Retry", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const unavailable = () => Object.assign(new Error("Service unavailable"), { status: 503 });
    apiMock.hostUpdate.mockImplementation(async () => { throw unavailable(); });
    render(<><HostUpdateIndicator /><HostUpdatesScreen layout="split" onClose={() => undefined} /></>);
    await waitFor(() => expect(apiMock.hostUpdate).toHaveBeenCalled());
    for (let round = 0; round < 8; round += 1) await act(async () => { await vi.advanceTimersByTimeAsync(5_100); });
    expect(apiMock.hostUpdate).toHaveBeenCalledTimes(7);
    expect(await screen.findByText(/Update status is unavailable right now/u)).toBeVisible();
    expect(screen.queryByText("Loading update status…")).toBeNull();
    expect(screen.queryByRole("button", { name: /Open updates/u })).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(apiMock.hostUpdate).toHaveBeenCalledTimes(7);
    apiMock.hostUpdate.mockResolvedValue(view(upToDate));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("heading", { name: "Up to date" })).toBeVisible();
    expect(apiMock.hostUpdate).toHaveBeenCalledTimes(8);
  });

  it("never runs the 503 retry timer without subscribers or while hidden", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    apiMock.hostUpdate.mockImplementation(async () => { throw Object.assign(new Error("Service unavailable"), { status: 503 }); });
    const { loadHostUpdate } = await import("../../host-update");
    await loadHostUpdate({ force: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(apiMock.hostUpdate).toHaveBeenCalledTimes(1);
    // A subscriber appears while the document is hidden: still paused.
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      render(<HostUpdatesScreen layout="split" onClose={() => undefined} />);
      await waitFor(() => expect(apiMock.hostUpdate).toHaveBeenCalledTimes(2));
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(apiMock.hostUpdate).toHaveBeenCalledTimes(2);
      visibility.mockReturnValue("visible");
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await vi.advanceTimersByTimeAsync(5_100); });
      expect(apiMock.hostUpdate.mock.calls.length).toBeGreaterThan(2);
    } finally { visibility.mockRestore(); }
  });

  it("keeps following a check that is still running after this browser's check returned", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    apiMock.hostUpdate.mockResolvedValueOnce(view(availableNightly)).mockResolvedValue(view(upToDate));
    apiMock.checkHostUpdate.mockResolvedValue({ update: { state: "ready", status: availableNightly }, checking: true, checkError: null });
    render(<HostUpdatesScreen layout="split" onClose={() => undefined} />);
    fireEvent.click(await screen.findByRole("button", { name: "Check now" }));
    // The host still reports a (scheduled) check: Check now stays disabled and the view polls.
    expect(await screen.findByRole("button", { name: "Checking…" })).toBeDisabled();
    const reads = apiMock.hostUpdate.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(3_100); });
    expect(apiMock.hostUpdate.mock.calls.length).toBeGreaterThan(reads);
    expect(await screen.findByRole("heading", { name: "Up to date" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Check now" })).toBeEnabled();
  });

  it("recovers after a dropped check with a fresh read and says the outcome is unknown", async () => {
    let staleRead!: (value: unknown) => void;
    apiMock.hostUpdate.mockResolvedValueOnce(view(availableNightly))
      .mockReturnValueOnce(new Promise((resolve) => { staleRead = resolve; }))
      .mockResolvedValue(view(upToDate));
    apiMock.checkHostUpdate.mockRejectedValue(new TypeError("Failed to fetch"));
    render(<HostUpdatesScreen layout="split" onClose={() => undefined} />);
    expect(await screen.findByRole("heading", { name: "Update available" })).toBeVisible();
    const { loadHostUpdate } = await import("../../host-update");
    void loadHostUpdate({ force: true });
    fireEvent.click(screen.getByRole("button", { name: "Check now" }));
    expect(await screen.findByText("The update check was sent, but its outcome is unknown. Showing the latest status.", { selector: "p" })).toBeVisible();
    // The fresh read lands even though the superseded one is still pending.
    expect(await screen.findByRole("heading", { name: "Up to date" })).toBeVisible();
    expect(apiMock.hostUpdate).toHaveBeenCalledTimes(3);
    await act(async () => { staleRead(view(availableNightly, true)); });
    expect(screen.getByRole("heading", { name: "Up to date" })).toBeVisible();
  });

  it("says a rejected check could not be started", async () => {
    apiMock.checkHostUpdate.mockRejectedValue(Object.assign(new Error("Forbidden"), { status: 403 }));
    await renderWith(view(upToDate));
    fireEvent.click(await screen.findByRole("button", { name: "Check now" }));
    expect(await screen.findByText("The update check could not be started. Try again shortly.", { selector: "p" })).toBeVisible();
  });

  it("renders host commands as code, without literal backticks", async () => {
    await renderWith({ update: { state: "unsupported", reason: "controller_unrecorded" }, checking: false });
    const note = await screen.findByText(/has not recorded which install controls it yet/u);
    expect(note.textContent).not.toContain("`");
    expect(note.querySelector("code")?.textContent).toBe("mono-agent web restart");
  });

  it("never lets a late status read replace a newer check result or re-disable Check now", async () => {
    let lateRead!: (value: unknown) => void;
    apiMock.hostUpdate.mockResolvedValueOnce(view(availableNightly)).mockReturnValueOnce(new Promise((resolve) => { lateRead = resolve; }));
    apiMock.checkHostUpdate.mockResolvedValue({ update: { state: "ready", status: upToDate }, checking: false, checkError: null });
    render(<HostUpdatesScreen layout="split" onClose={() => undefined} />);
    expect(await screen.findByRole("heading", { name: "Update available" })).toBeVisible();
    const { loadHostUpdate } = await import("../../host-update");
    const pending = loadHostUpdate({ force: true });
    fireEvent.click(screen.getByRole("button", { name: "Check now" }));
    expect(await screen.findByRole("heading", { name: "Up to date" })).toBeVisible();
    await act(async () => { lateRead(view(availableNightly, true)); await pending; });
    expect(screen.getByRole("heading", { name: "Up to date" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Check now" })).toBeEnabled();
  });

  it.each([
    ["malformed success JSON", {}],
    ["a future update state", { update: { state: "applying", progress: 0.5 }, checking: false }],
    ["a ready view without its core shape", { update: { state: "ready", status: { channel: "nightly" } }, checking: false }],
  ])("shows %s as not available in this console version", async (_label, body) => {
    apiMock.hostUpdate.mockResolvedValue(body);
    render(<><HostUpdateIndicator /><HostUpdatesScreen layout="split" onClose={() => undefined} /></>);
    expect(await screen.findByText(/not available in this console version/u)).toBeVisible();
    expect(screen.queryByRole("button", { name: /Open updates/u })).toBeNull();
    expect(screen.queryByRole("button", { name: /Check now/u })).toBeNull();
  });

  it.each([
    ["an unknown relation", view({ ...availableNightly, relation: "sideways" as never })],
    ["an unknown availability state", view({ ...availableNightly, availability: { state: "maybe" } as never })],
  ])("keeps the view and says the status is not recognised for %s", async (_label, body) => {
    await renderWith(body);
    expect(await screen.findByRole("heading", { name: "Cannot compare" })).toBeVisible();
    expect(screen.getByText("The update status is not recognised by this console version.")).toBeVisible();
    expect(screen.getByRole("region", { name: "Agents" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Check now" })).toBeEnabled();
  });

  it("never guesses a channel, source state or notes source from future enum values", async () => {
    await renderWith(view({
      ...stableNotes,
      channel: "preview" as never,
      install: { ...availableNightly.install, build: { ...availableNightly.install.build, sourceState: "patched" } as never },
      changes: { ...stableNotes.changes, source: "registry" } as never,
    }));
    await screen.findByText("Unknown channel");
    openInstallDetails();
    expect(screen.getByText("Unknown channel")).toBeVisible();
    expect(screen.getByText(/source state unknown/u)).toBeVisible();
    expect(screen.getByText(/Release notes for.*source unknown/u)).toBeVisible();
    expect(screen.queryByText(/modified|GitHub release|^stable(?: \(default\))?$/u)).toBeNull();
  });

  it("times out stalled reads even without AbortSignal.timeout", async () => {
    vi.stubGlobal("AbortSignal", {});
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      apiMock.hostUpdate.mockImplementation((input?: AbortSignal) => {
        signal = input;
        return new Promise((_resolve, reject) => input?.addEventListener("abort", () => reject(input.reason), { once: true }));
      });
      render(<HostUpdatesScreen layout="split" onClose={() => undefined} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(14_999); });
      expect(signal?.aborted).toBe(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(signal?.aborted).toBe(true);
      expect(screen.getByText("The update status could not be loaded.")).toBeVisible();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("degrades unknown rollout, ownership, running-build, change and apply values locally", async () => {
    await renderWith(view({
      ...availableNightly,
      rollout: { ...availableNightly.rollout, restart: { ...availableNightly.rollout.restart, state: "partial" as never } },
      changes: { kind: "diffstat" } as never,
      apply: { available: true, mode: "console", reasons: null } as never,
      services: [
        { ...availableNightly.services[0]!, ownership: "co-owned" as never, ownershipEvidence: "attested" as never },
        { ...availableNightly.services[2]!, runningBuild: { state: "unknown", reason: "later" as never } },
      ],
      staleReason: "reticulating" as never,
      extra: { unread: true },
    } as never));
    expect(await screen.findByRole("heading", { name: "Update available" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "What’s new" })).toBeNull();
    const services = screen.getByRole("region", { name: "Agents" });
    expect(within(services).getByText("Unknown")).toBeVisible();
    expect(within(services).getByText("atlas")).toBeVisible();
    expect(within(services).getByText("Running build unknown")).toBeVisible();
  });

  it("accepts every generated contract fixture for the update routes as-is", () => {
    const routes = fixtures.fixtures.filter((fixture) => fixture.type === "ApiHostUpdate" || fixture.type === "ApiHostUpdateCheck");
    expect(routes.length).toBeGreaterThanOrEqual(5);
    for (const fixture of routes) {
      const value = fixture.value as { update: unknown; checking: boolean };
      expect(parseHostUpdateView(value)).toEqual({ update: value.update, checking: value.checking });
    }
  });

  it("accepts every generated contract fixture for the progress route as-is, including a move's revision", () => {
    const routes = fixtures.fixtures.filter((fixture) => fixture.type === "ApiHostUpdateOperation");
    expect(routes.some((fixture) => (fixture.value as { operation: { revision?: string } | null }).operation?.revision !== undefined)).toBe(true);
    for (const fixture of routes) {
      const value = fixture.value as { operation: Record<string, unknown> | null };
      expect(parseHostUpdateOperation(value)).toEqual(value.operation);
    }
  });

  it("renders malformed host times as unknown and never throws", async () => {
    const malformed = {
      ...availableNightly, lastCheckedAt: "not a date", staleReason: "check_failed",
      install: { ...availableNightly.install, build: { state: "attested", commit: "a".repeat(40), sourceState: "clean", completedAt: "soon" } },
      error: { code: "fetch_failed", message: "The upstream could not be reached.", at: "yesterday-ish" },
    } as const;
    await renderWith(view(malformed as never));
    expect(await screen.findByRole("heading", { name: "Update available" })).toBeVisible();
    const stat = screen.getByText("Last checked", { selector: ".host-update-stat-label" }).closest(".host-update-stat")!;
    expect(stat).toHaveTextContent("Unknown time");
    expect(screen.getByText(/Last check failed at an unknown time/u)).toBeVisible();
    openInstallDetails();
    const fact = screen.getByText("Last checked", { selector: "dt" }).closest(".host-update-fact")!;
    expect(fact).toHaveTextContent("Unknown time");
    expect(document.body.textContent).not.toMatch(/not a date|yesterday-ish|NaN|Invalid Date/u);
  });

  it("explains an older console server (404) and an unverified controller", async () => {
    apiMock.hostUpdate.mockRejectedValue(Object.assign(new Error("Not found"), { status: 404 }));
    const { unmount } = render(<HostUpdatesScreen layout="split" onClose={() => undefined} />);
    expect(await screen.findByText(/not supported by this console server/u)).toBeVisible();
    expect(screen.queryByText(/could not be loaded/u)).toBeNull();
    unmount();
    resetHostUpdateState();
    await renderWith({ update: { state: "unsupported", reason: "controller_unverified" }, checking: false });
    expect(await screen.findByText(/could not verify which install controls it/u)).toBeVisible();
  });

  it("treats a recently_checked reply as a current result, not a failure", async () => {
    apiMock.checkHostUpdate.mockResolvedValue({ update: { state: "ready", status: upToDate }, checking: false,
      checkError: { code: "recently_checked", message: "Checked moments ago; showing the latest result.", at: "2030-01-02T12:00:00.000Z" } });
    await renderWith(view(upToDate));
    fireEvent.click(await screen.findByRole("button", { name: "Check now" }));
    expect(await screen.findByText("Checked moments ago; showing the latest result.", { selector: "p" })).toBeVisible();
    expect(screen.queryByText(/Update check failed/u)).toBeNull();
  });

  it("asks for a check when the inputs changed instead of showing the old target", async () => {
    await renderWith(view({ ...availableNightly, target: null, relation: null, availability: null, changes: null, stale: true, staleReason: "inputs_changed" }));
    expect(await screen.findByRole("heading", { name: "Check needed" })).toBeVisible();
    openInstallDetails();
    expect(screen.getByText("Check needed for the current settings")).toBeVisible();
  });
});

describe("header update indicator", () => {
  it("appears only when an update or a restart is pending and opens the Updates view", async () => {
    apiMock.hostUpdate.mockResolvedValue(view(upToDate));
    const { unmount } = render(<HostUpdateIndicator />);
    await waitFor(() => expect(apiMock.hostUpdate).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: /Open updates/u })).toBeNull();
    unmount();
    resetHostUpdateState();
    apiMock.hostUpdate.mockResolvedValue(view(availableNightly));
    const listener = vi.fn();
    window.addEventListener("mono-agent:agent-settings", listener);
    render(<HostUpdateIndicator />);
    fireEvent.click(await screen.findByRole("button", { name: "Update available. Open updates" }));
    expect((listener.mock.calls[0]![0] as CustomEvent).detail).toEqual({ section: "updates" });
    window.removeEventListener("mono-agent:agent-settings", listener);
  });

  it("says blocked, not available, when the host's readiness checks would refuse the update", async () => {
    apiMock.hostUpdate.mockResolvedValue(view(readinessBlocked));
    render(<HostUpdateIndicator />);
    expect(await screen.findByRole("button", { name: "Update blocked. Open updates" })).toHaveAttribute("title", "Update blocked");
    expect(screen.queryByRole("button", { name: "Update available. Open updates" })).toBeNull();
  });

  it("shows for an owned service that needs a restart even when the rollout is neutral", async () => {
    apiMock.hostUpdate.mockResolvedValue(view({
      ...upToDate, rollout: { targetBuilt: null, restart: { state: "no_target", ownedRunning: 1, onTarget: 0, needsRestart: 0, unknown: 1 } },
      services: [{ ...upToDate.services[0]!, needsRestart: true }],
    }));
    render(<HostUpdateIndicator />);
    expect(await screen.findByRole("button", { name: "Services need a restart. Open updates" })).toBeVisible();
  });

  it("names a pending restart and stays hidden when the status cannot load", async () => {
    apiMock.hostUpdate.mockResolvedValue(view(restartPending));
    const { unmount } = render(<HostUpdateIndicator />);
    expect(await screen.findByRole("button", { name: "Services need a restart. Open updates" })).toBeVisible();
    unmount();
    resetHostUpdateState();
    apiMock.hostUpdate.mockRejectedValue(new Error("offline"));
    render(<HostUpdateIndicator />);
    await waitFor(() => expect(apiMock.hostUpdate).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("button", { name: /Open updates/u })).toBeNull();
  });
});

describe("apply from Console Updates", () => {
  async function renderWithTimers() {
    apiMock.hostUpdate.mockResolvedValue(view(applyAvailable));
    await act(async () => { render(<HostUpdatesScreen layout="split" onClose={() => undefined} />); });
  }

  async function begin(button: string, confirmation: string) {
    const trigger = await screen.findByRole("button", { name: button });
    await waitFor(() => expect(trigger).toBeEnabled());
    fireEvent.click(trigger);
    const dialog = await screen.findByRole("alertdialog");
    expect(apiMock.applyHostUpdate).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: confirmation }));
  }

  it.each([
    ["Update atlas", { agents: ["svc_0000000000000001"], console: false }],
    ["Update Web console", { agents: [], console: true }],
  ] as const)("confirms only the selected service via %s and shows a no-op", async (button, selection) => {
    apiMock.applyHostUpdate.mockResolvedValue({ result: "nothing-to-do" });
    await renderWith(view(applyAvailable));
    expect(screen.queryByRole("button", { name: "Update beacon" })).not.toBeInTheDocument();
    await begin(button, "Confirm update");
    expect(apiMock.applyHostUpdate).toHaveBeenCalledExactlyOnceWith({
      confirmed: true, selection, expectedTarget: { channel: "nightly", commit: "b".repeat(40), checkedAt: applyAvailable.lastCheckedAt },
    }, expect.any(AbortSignal));
    expect(await screen.findByText(/Nothing to do/u)).toBeVisible();
    // Said once in the polite region (no operation exists to announce).
    await waitFor(() => expect(document.querySelector('[aria-live="polite"]')).toHaveTextContent(/^Nothing to do — the target is built/u));
  });

  it("shows policy opt-out and never offers a foreground console an Apply control", async () => {
    await renderWith(view(applyDisabled));
    expect(await screen.findByText(/turned off in the host/u)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Update all" })).not.toBeInTheDocument();
    apiMock.hostUpdate.mockResolvedValue({ update: { state: "unsupported", reason: "not_managed" }, checking: false });
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(await screen.findByText(/reported by a console running as a managed background service/u)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Update all" })).not.toBeInTheDocument();
    expect(apiMock.applyHostUpdate).not.toHaveBeenCalled();
  });

  it("requires a fresh check and a new confirmation after a target conflict", async () => {
    apiMock.applyHostUpdate.mockRejectedValueOnce(new ApiError("The confirmed target changed. Check now, then confirm the current target.", 409, "update_target_changed"));
    await renderWith(view(applyAvailable));
    await begin("Update all", "Confirm update all");
    expect(await screen.findByText(/confirmed target changed/u)).toBeVisible();
    expect(screen.getByRole("button", { name: "Update all" })).toBeDisabled();
    const refreshed = { ...applyAvailable, lastCheckedAt: "2030-01-02T12:02:00.000Z", target: { ...applyAvailable.target!, commit: "d".repeat(40) } };
    apiMock.checkHostUpdate.mockResolvedValue({ ...view(refreshed), checkError: null });
    apiMock.hostUpdate.mockResolvedValue(view(refreshed));
    apiMock.applyHostUpdate.mockResolvedValue({ result: "nothing-to-do" });
    fireEvent.click(screen.getByRole("button", { name: "Check now" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Update all" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Update all" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/dddddddd/u)).toBeVisible();
    expect(apiMock.applyHostUpdate).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm update all" }));
    expect(await screen.findByText(/Nothing to do/u)).toBeVisible();
    expect(apiMock.applyHostUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ expectedTarget: expect.objectContaining({ commit: "d".repeat(40) }) }), expect.any(AbortSignal));
  });

  it("reattaches after a lost response and displays an interrupted terminal result without retrying", async () => {
    apiMock.applyHostUpdate.mockImplementationOnce(async () => {
      apiMock.hostUpdateOperation.mockResolvedValue({ operation: { ...applyRestarting, result: "interrupted", recoveryRequired: false } });
      throw new Error("connection closed");
    });
    await renderWith(view(applyAvailable));
    await begin("Update all", "Confirm update all");
    expect(await screen.findByRole("heading", { name: "Update interrupted" })).toBeVisible();
    expect(screen.getByText(/on the host for details before retrying/u)).toBeVisible();
    expect(apiMock.applyHostUpdate).toHaveBeenCalledTimes(1);
  });

  it("hands a console this page replaced to the service worker as the operator's own build", async () => {
    // The page that pressed Apply is the one still running the old console
    // build: the new one is taken as soon as it is staged, not after a hard reload.
    apiMock.applyHostUpdate.mockImplementationOnce(async () => {
      apiMock.hostUpdateOperation.mockResolvedValue({ operation: applyRestarting });
      return { result: "accepted", operationId: applyRestarting.operationId };
    });
    await renderWith(view(applyAvailable));
    await begin("Update all", "Confirm update all");
    expect(await screen.findByRole("heading", { name: "Console restarting — reconnecting…" })).toBeVisible();
    expect(workerMock.noteOwnConsoleUpdate).not.toHaveBeenCalled();

    apiMock.hostUpdateOperation.mockResolvedValue({ operation: applySucceeded });
    expect(await screen.findByRole("heading", { name: "Update succeeded" })).toBeVisible();
    expect(workerMock.noteOwnConsoleUpdate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an update this page did not start", applySucceeded, false],
    ["an update that left the console on its build", {
      ...applySucceeded,
      services: applySucceeded.services.map((row) => row.kind === "web-console" ? { ...row, state: "on-target" } : row),
    }, true],
    ["an update that failed", applyFailed, true],
  ] as const)("does not take a new console build for %s", async (_label, finished, own) => {
    if (own) {
      apiMock.applyHostUpdate.mockImplementationOnce(async () => {
        apiMock.hostUpdateOperation.mockResolvedValue({ operation: applyRestarting });
        return { result: "accepted", operationId: applyRestarting.operationId };
      });
      await renderWith(view(applyAvailable));
      await begin("Update all", "Confirm update all");
      expect(await screen.findByRole("heading", { name: "Console restarting — reconnecting…" })).toBeVisible();
    } else {
      // Started from the host's own CLI: this page only watched it.
      apiMock.hostUpdateOperation.mockResolvedValue({ operation: applyRestarting });
      await renderWith(view(applyAvailable));
      expect(await screen.findByRole("heading", { name: "Console restarting — reconnecting…" })).toBeVisible();
    }

    apiMock.hostUpdateOperation.mockResolvedValue({ operation: finished });
    expect(await screen.findByRole("heading", { name: finished.result === "failed" ? "Update failed" : "Update succeeded" })).toBeVisible();
    expect(workerMock.noteOwnConsoleUpdate).not.toHaveBeenCalled();
  });

  it("can show journal progress even while the Apply response is still pending", async () => {
    let reply!: (result: unknown) => void;
    apiMock.applyHostUpdate.mockImplementationOnce(async () => {
      apiMock.hostUpdateOperation.mockResolvedValue({ operation: applyRestarting });
      return await new Promise<unknown>((resolve) => { reply = resolve; });
    });
    await renderWith(view(applyAvailable));
    await begin("Update all", "Confirm update all");
    expect(await screen.findByRole("heading", { name: "Console restarting — reconnecting…" })).toBeVisible();
    await act(async () => { reply({ result: "accepted", operationId: applyRestarting.operationId }); });
    expect(apiMock.applyHostUpdate).toHaveBeenCalledTimes(1);
  });

  it.each([
    [503, "update_not_started", "The update did not start. Try again shortly."],
    [409, "update_preflight_refused", "The host's current build could not be verified. Run mono-agent update status on the host for details."],
  ] as const)("shows a definite refusal (%s, %s) and re-enables Apply without another check or submit", async (status, code, message) => {
    apiMock.applyHostUpdate.mockRejectedValueOnce(new ApiError(message, status, code));
    await renderWith(view(applyAvailable));
    await begin("Update all", "Confirm update all");
    expect(await screen.findByText(message, { selector: ".host-update-detail" })).toBeVisible();
    // A refusal before any operation exists still reaches the polite region.
    expect(document.querySelector('[aria-live="polite"]')).toHaveTextContent(message);
    await waitFor(() => expect(screen.getByRole("button", { name: "Update all" })).toBeEnabled());
    expect(screen.queryByRole("heading", { name: "Looking for update progress…" })).not.toBeInTheDocument();
    expect(apiMock.checkHostUpdate).not.toHaveBeenCalled();
    expect(apiMock.applyHostUpdate).toHaveBeenCalledTimes(1);
  });

  it("bounds an uncertain 503 wait, but only concludes not started with a readable unchanged journal", async () => {
    vi.useFakeTimers();
    apiMock.applyHostUpdate.mockRejectedValueOnce(new ApiError("Admission unknown", 503, "update_admission_unknown"));
    apiMock.hostUpdateOperation.mockResolvedValue({ operation: applyFailed });
    await renderWithTimers();
    fireEvent.click(screen.getByRole("button", { name: "Update all" }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Confirm update all" })); });
    expect(screen.getByRole("heading", { name: "Looking for update progress…" })).toBeVisible();
    await act(async () => { await vi.advanceTimersByTimeAsync(149_000); });
    const update = screen.getByRole("button", { name: "Update all" });
    expect(update).toBeDisabled();
    apiMock.hostUpdateOperation.mockRejectedValue(new Error("Offline"));
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(screen.queryByText(/The update did not start/u)).not.toBeInTheDocument();
    expect(update).toBeDisabled();
    apiMock.hostUpdateOperation.mockResolvedValue({ operation: applyFailed });
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    expect(screen.getByText(/The update did not start/u, { selector: ".host-update-detail" })).toBeVisible();
    // The polite region says it too.
    expect(document.querySelector('[aria-live="polite"]')).toHaveTextContent("The update did not start. You can try again.");
    expect(update).toBeEnabled();
    expect(apiMock.applyHostUpdate).toHaveBeenCalledTimes(1);
  });

  it("keeps recovery on the host until an interrupted operation is reconciled", async () => {
    vi.useFakeTimers();
    const interrupted = { ...applyRestarting, result: "interrupted", recoveryRequired: true } as const;
    apiMock.hostUpdateOperation.mockResolvedValue({ operation: interrupted });
    await renderWithTimers();
    const update = screen.getByRole("button", { name: "Update all" });
    expect(screen.getByText(/recover the interrupted update from the host CLI/u)).toBeVisible();
    expect(update).toBeDisabled();
    apiMock.hostUpdateOperation.mockResolvedValue({ operation: { ...interrupted, recoveryRequired: false } });
    await act(async () => { await vi.advanceTimersByTimeAsync(6200); });
    expect(update).toBeEnabled();
    expect(screen.getByText(/Last update interrupted/u)).toBeVisible();
  });

  it("handles newer stages and service states, keeps unknown outcomes blocked, and distinguishes unreadable from offline", async () => {
    vi.useFakeTimers();
    const newer = { ...applyRestarting, stage: "verifying-new-build",
      services: [{ ...applyRestarting.services[0], state: "on-newer-build" }] };
    apiMock.hostUpdateOperation.mockResolvedValue({ operation: newer });
    await renderWithTimers();
    expect(screen.getByRole("heading", { name: "Updating…" })).toBeVisible();
    const progress = screen.getByRole("region", { name: "Update progress" });
    expect(within(progress).getByText("Unknown")).toBeVisible();
    apiMock.hostUpdateOperation.mockRejectedValue(new ApiError("Unreadable", 503, "update_progress_unreadable"));
    await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
    expect(screen.getByRole("heading", { name: "Update progress unreadable" })).toBeVisible();
    expect(screen.queryByText(/Connection lost/u)).not.toBeInTheDocument();
    // The polite region says so too (and later that progress is readable again).
    const live = document.querySelector('[aria-live="polite"]')!;
    expect(live).toHaveTextContent("Update progress unreadable.");
    apiMock.hostUpdateOperation.mockResolvedValue({ operation: { ...newer, result: "finished-with-skips" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
    expect(screen.getByRole("heading", { name: "Update result unknown" })).toBeVisible();
    expect(live).toHaveTextContent("Update progress available again. Update result unknown.");
    expect(screen.getByText(/does not recognize the result/u)).toBeVisible();
    expect(screen.getByRole("button", { name: "Update all" })).toBeDisabled();
    apiMock.hostUpdateOperation.mockResolvedValue({ operation: { ...newer, result: "succeeded" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(6100); });
    expect(screen.getByRole("heading", { name: "Update succeeded" })).toBeVisible();
    expect(within(progress).getByText("Unknown")).toBeVisible();
  });

  it("hides update controls for the built target when all services, or a specific row, are already on it", async () => {
    await renderWith(view(applyCurrent));
    expect(await screen.findByText("Everything is up to date.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Update all" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Update atlas" })).not.toBeInTheDocument();
    const pending = { ...applyCurrent, rollout: { ...applyCurrent.rollout, restart: { ...applyCurrent.rollout.restart, state: "restart_pending" as const, onTarget: 1, needsRestart: 1 } },
      services: [applyAvailable.services[0]!, applyCurrent.services[1]!] };
    apiMock.hostUpdate.mockResolvedValue(view(pending));
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(await screen.findByRole("button", { name: "Update atlas" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Update Web console" })).not.toBeInTheDocument();
  });

  it("offers a stopped service left by the updater a restart retry even when running services are already on target", async () => {
    const stopped = { ...applyCurrent.services[0]!, loaded: false, runningBuild: { state: "unknown", reason: "not_running" } } as const;
    apiMock.hostUpdateOperation.mockResolvedValue({ operation: { ...applyFailed, retryServiceIds: [stopped.id] } });
    await renderWith(view({ ...applyCurrent, services: [stopped, applyCurrent.services[1]!] }));
    expect(await screen.findByText("Retry restart")).toBeVisible();
    expect(screen.getByRole("button", { name: "Update all" })).toBeEnabled();
    expect(screen.queryByText("Everything is up to date.")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Update atlas" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/Services left stopped by a previous update may restart/u)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Update Web console" })).not.toBeInTheDocument();
  });

  it("rejects malformed progress instead of treating it as success", () => {
    expect(parseHostUpdateOperation({ operation: null })).toBe(null);
    expect(parseHostUpdateOperation({ operation: applySucceeded })).toEqual(applySucceeded);
    expect(parseHostUpdateOperation({ operation: applyFailed })).toEqual(applyFailed);
    expect(parseHostUpdateOperation({ operation: { ...applySucceeded, result: "new-result" } })?.result).toBe("unknown");
    expect(parseHostUpdateOperation({ operation: { ...applySucceeded, updatedAt: "yesterday" } })).toBeUndefined();
    expect(parseHostUpdateOperation({ operation: { ...applySucceeded, services: [{}] } })).toBeUndefined();
  });
});

describe("console Updates screen — moving an npm host to the managed clone", () => {
  it("offers the first move as Update all only, with the disk, time and interruption warning", async () => {
    apiMock.applyHostUpdate.mockResolvedValue({ result: "accepted", operationId: "op-0123456789abcdef" });
    await renderWith(view(firstMove));
    // A candidate, never "available": the move is verified only when it runs.
    expect(await screen.findByRole("heading", { name: "Nightly move candidate" })).toBeVisible();
    // No per-service updates for a move.
    expect(screen.queryByRole("button", { name: /^Update atlas$/u })).toBeNull();
    await waitFor(() => expect(screen.getByRole("button", { name: "Move to managed clone" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Move to managed clone" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Move to the managed clone?" });
    expect(within(dialog).getByText(/about 4 GB of free disk space and can take 10–30 minutes; nothing stops before it is built/u)).toBeVisible();
    expect(within(dialog).getByText(/busy agents are interrupted, and the web console restarts last/u)).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm move" }));
    await waitFor(() => expect(apiMock.applyHostUpdate).toHaveBeenCalledTimes(1));
    expect(apiMock.applyHostUpdate.mock.calls[0]![0]).toEqual({
      confirmed: true, selection: { all: true }, expectedTarget: { channel: "nightly", commit: "b".repeat(40), checkedAt: firstMove.lastCheckedAt },
    });
  });

  it.each(["launchd", "systemd"] as const)("shows npm stable as check-only with the npm command on %s", async (inventory) => {
    await renderWith(view({ ...npmStable, inventory }));
    expect(await screen.findByText("Use npm to install stable updates for this installation.")).toBeVisible();
    expect(screen.getByText("npm install -g @mono-agent/app@latest")).toBeVisible();
    const moveCommand = screen.queryByText("mono-agent update status --channel nightly");
    if (inventory === "launchd") expect(moveCommand).toBeVisible();
    else expect(moveCommand).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Move to managed clone|Update all/u })).toBeNull();
  });

  it("names a member that needs repair on the host and offers no resume", async () => {
    apiMock.hostUpdateOperation.mockResolvedValue({ operation: { ...moveInterrupted, services: [{ ...moveInterrupted.services[0]!, state: "needs-repair" }, moveInterrupted.services[1]!] } });
    const reason = { code: "move_repair_required", message: "The move cannot resume until atlas is repaired on the host: a definition write was interrupted while the move had it stopped. Run mono-agent update status on the host for the steps." };
    await renderWith(view({ ...resumeMove, apply: { available: false, reasons: [reason], mode: "resume" } }));
    expect(await screen.findByText("Needs repair on the host")).toBeVisible();
    expect(await screen.findByText(/until atlas is repaired on the host/u)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Resume move" })?.hasAttribute("disabled") ?? true).toBe(true);
    // Neither the summary nor the progress panel asks for a resume that is not offered.
    expect(screen.getByRole("heading", { name: "Move needs repair" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Move not finished" })).toBeNull();
    expect(screen.getByText(/needs repair on the host\. Repair it there, then resume the move\./u)).toBeVisible();
    expect(await screen.findByText(/Repair the service marked below on the host, then resume/u)).toBeVisible();
    expect(screen.queryByText(/Resume it to finish/u)).toBeNull();
  });

  it("gives a move blocked by an occupied checkout location its own headline, with the candidate as context", async () => {
    const occupied = "The managed clone's checkout location on the host is occupied, so a move cannot start. Inspect it on the host and move it aside (mono-agent update status there names it), then check again.";
    await renderWith(view({ ...firstMove, apply: { available: false, reasons: [{ code: "move_location_occupied", message: occupied }] } }));
    expect(await screen.findByRole("heading", { name: "Move blocked" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Cannot compare" })).toBeNull();
    const summary = screen.getByRole("heading", { name: "Move blocked" }).closest("section")!;
    expect(within(summary as HTMLElement).getByText(/origin\/main is the candidate for moving this npm installation/u)).toBeVisible();
    expect(screen.getByText(occupied)).toBeVisible();
    expect(screen.queryByRole("button", { name: /Move to managed clone|Update all/u })).toBeNull();
  });

  it("offers the first move again after a move that ended before any stop (no recovery required)", async () => {
    apiMock.hostUpdateOperation.mockResolvedValue({ operation: { ...moveInterrupted, stage: "creating-clone", recoveryRequired: false } });
    await renderWith(view(firstMove));
    await waitFor(() => expect(screen.getByRole("button", { name: "Move to managed clone" })).toBeEnabled());
  });

  it("resumes an interrupted move explicitly, bound to its frozen target and revision", async () => {
    apiMock.hostUpdateOperation.mockResolvedValue({ operation: moveInterrupted });
    apiMock.applyHostUpdate.mockResolvedValue({ result: "accepted", operationId: "op-0123456789abcdef" });
    await renderWith(view(resumeMove));
    expect(await screen.findByRole("heading", { name: "Move not finished" })).toBeVisible();
    expect(await screen.findByRole("heading", { name: "Move interrupted" })).toBeVisible();
    expect(await screen.findByText(/Resume it to finish; services already moved keep running on the managed clone/u)).toBeVisible();
    await waitFor(() => expect(screen.getByRole("button", { name: "Resume move" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Resume move" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Resume the interrupted move?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm resume" }));
    await waitFor(() => expect(apiMock.applyHostUpdate).toHaveBeenCalledTimes(1));
    expect(apiMock.applyHostUpdate.mock.calls[0]![0]).toEqual({
      confirmed: true, selection: { all: true }, resume: resumeMove.apply.resumeTarget,
    });
  });

  it("follows a resume of the same operation by its new revision, not as an update that did not start", async () => {
    vi.useFakeTimers();
    apiMock.hostUpdateOperation.mockResolvedValue({ operation: moveInterrupted });
    apiMock.applyHostUpdate.mockResolvedValue({ result: "accepted", operationId: moveInterrupted.operationId });
    apiMock.hostUpdate.mockResolvedValue(view(resumeMove));
    await act(async () => { render(<HostUpdatesScreen layout="split" onClose={() => undefined} />); });
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    fireEvent.click(screen.getByRole("button", { name: "Resume move" }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Confirm resume" })); });
    // The host records the resume: same operation (and, with a fixed clock, the same updatedAt), new revision, active again.
    const { recoveryRequired: _recovery, ...rest } = moveInterrupted;
    const resumed = { ...rest, result: "active" as const, revision: `${moveInterrupted.updatedAt}#15` };
    apiMock.hostUpdateOperation.mockResolvedValue({ operation: resumed });
    await act(async () => { await vi.advanceTimersByTimeAsync(160_000); });
    expect(screen.queryByText(/did not start/u)).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Looking for update progress…" })).not.toBeInTheDocument();
  });

  it("refreshes the status when a move is retried between two polls (interrupted again, new revision)", async () => {
    vi.useFakeTimers();
    apiMock.hostUpdateOperation.mockResolvedValue({ operation: moveInterrupted });
    apiMock.hostUpdate.mockResolvedValue(view(resumeMove));
    await act(async () => { render(<HostUpdatesScreen layout="split" onClose={() => undefined} />); });
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    const reads = apiMock.hostUpdate.mock.calls.length;
    // Same result and recovery flag, but the host moved on: the confirmation revision in the status is stale.
    const retried = { ...moveInterrupted, revision: `${moveInterrupted.updatedAt}#22` };
    apiMock.hostUpdate.mockResolvedValue(view({ ...resumeMove, apply: { ...resumeMove.apply, resumeTarget: { ...resumeMove.apply.resumeTarget!, revision: retried.revision } } }));
    apiMock.hostUpdateOperation.mockResolvedValue({ operation: retried });
    await act(async () => { await vi.advanceTimersByTimeAsync(7_000); });
    expect(apiMock.hostUpdate.mock.calls.length).toBeGreaterThan(reads);
    fireEvent.click(screen.getByRole("button", { name: "Resume move" }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Confirm resume" })); });
    expect(apiMock.applyHostUpdate.mock.calls.at(-1)![0]).toMatchObject({ resume: { revision: retried.revision } });
  });

  it("names the managed clone's CLI after a successful move", async () => {
    apiMock.hostUpdateOperation.mockResolvedValue({ operation: moveSucceeded });
    await renderWith(view({ ...upToDate, install: { ...upToDate.install, sourceKind: "updater-managed-clone" } }));
    expect(await screen.findByText('node "$HOME/.mono-agent/updates/source/repo/packages/app/dist/cli.js"')).toBeVisible();
  });
});

describe("console Updates screen — readiness before Update or Move", () => {
  it("lists every blocker with the services it names and the next step, and offers no Update", async () => {
    await renderWith(view(readinessBlocked));
    expect(await screen.findByRole("heading", { name: "Update blocked" })).toBeVisible();
    const blockers = screen.getByRole("region", { name: "Before updating" });
    for (const reason of readinessBlocked.apply.reasons) {
      expect(within(blockers).getByText(reason.message)).toBeVisible();
      expect(within(blockers).getByText(`Next: ${reason.remedy!}`)).toBeVisible();
    }
    const services = within(blockers).getByRole("list", { name: "Affected services" });
    expect(within(services).getByText("comet")).toBeVisible();
    expect(within(services).getByText(/orphaned controller: the controller CLI it records no longer exists/u)).toBeVisible();
    openInstallDetails();
    expect(screen.getByText("pnpm 11.18.0 (installed on the host)")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Update all" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Update comet$/u })).toBeNull();
  });

  it("blocks the move with every reason, and offers a clean candidate as a candidate with what stays unverified", async () => {
    await renderWith(view(firstMoveBlocked));
    expect(await screen.findByRole("heading", { name: "Move blocked" })).toBeVisible();
    const blockers = screen.getByRole("region", { name: "Before the move can start" });
    expect(within(blockers).getByText(/checkout location on the host is occupied/u)).toBeVisible();
    expect(within(blockers).getByText("The host could not verify the full service roster.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Move to managed clone" })).toBeNull();
    expect(screen.getByRole("region", { name: "Checked only when the move runs" })).toBeVisible();
  });

  it("presents a first move as a candidate, never as available", async () => {
    await renderWith(view(firstMoveCandidate));
    expect(await screen.findByRole("heading", { name: "Nightly move candidate" })).toBeVisible();
    expect(screen.queryByText(/Nightly available/u)).toBeNull();
    const unverified = screen.getByRole("region", { name: "Checked only when the move runs" });
    for (const item of firstMoveCandidate.apply.unverified!) expect(within(unverified).getByText(item)).toBeVisible();
    expect(within(unverified).getByText(/nothing is moved and the move can be retried/u)).toBeVisible();
    await waitFor(() => expect(screen.getByRole("button", { name: "Move to managed clone" })).toBeEnabled());
  });

  it("shows a failed move's typed cause and next step instead of only pointing to the host", async () => {
    apiMock.hostUpdateOperation.mockResolvedValue({ operation: moveFailedTool });
    await renderWith(view(firstMoveCandidate));
    // An earlier failure is history: its summary opens the cause.
    fireEvent.click(await screen.findByText(/^Last move failed — nothing was moved/u));
    expect(await screen.findByText(moveFailedTool.failure!.message)).toBeVisible();
    expect(screen.getByText(`Next: ${moveFailedTool.failure!.remedy}`)).toBeVisible();
  });

  it("enables Update or Move only when available is true AND the reasons are explicitly empty (contradictory payloads stay blocked)", async () => {
    for (const [status, button] of [[readinessBlocked, "Update all"], [firstMoveBlocked, "Move to managed clone"]] as const) {
      const contradictory = { ...status, apply: { ...status.apply, available: true } };
      const parsed = parseHostUpdateView(view(contradictory));
      expect(parsed?.update.state === "ready" && parsed.update.status.apply.available).toBe(false);
      apiMock.hostUpdate.mockResolvedValue(view(contradictory));
      apiMock.hostUpdateOperation.mockResolvedValue({ operation: null });
      const { unmount } = render(<HostUpdatesScreen layout="split" onClose={() => undefined} />);
      expect(await screen.findByRole("heading", { name: status === readinessBlocked ? "Update blocked" : "Move blocked" })).toBeVisible();
      expect(screen.queryByRole("button", { name: button })).toBeNull();
      for (const reason of status.apply.reasons) expect(screen.getByText(reason.message)).toBeVisible();
      unmount();
      resetHostUpdateState();
    }
    // An older payload without a reasons array is not confirmable either.
    const noReasons = parseHostUpdateView(view({ ...applyAvailable, apply: { available: true } as never }));
    expect(noReasons?.update.state === "ready" && noReasons.update.status.apply.available).toBe(false);
  });

  it("lists a long service list up to a display cap and says how many more, and when the blockers were found", async () => {
    apiMock.hostUpdate.mockResolvedValue(view(readinessManyServices));
    apiMock.hostUpdateOperation.mockResolvedValue({ operation: null });
    render(<HostUpdatesScreen layout="split" onClose={() => undefined} />);
    const list = await screen.findByRole("list", { name: "Affected services" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(13);
    expect(within(list).getByText(/^and 28 more; mono-agent update status on the host lists every one\.$/u)).toBeVisible();
    expect(screen.getByText(/Found by the host's checks/u)).toBeVisible();
  });

  it("keeps local blockers visible after a failed upstream check, the same way in the panel, the header and the Settings badge", async () => {
    const update = (fixture: typeof readinessBlocked): HostUpdateState => ({
      view: parseHostUpdateView(view(fixture)) ?? null, loading: false, loadError: false,
      requesting: false, checkFeedback: null, starting: false, unavailable: false,
    });
    const stale = { ...readinessBlocked, stale: true, staleReason: "check_failed" as const, error: { code: "network", message: "The check failed.", at: "2030-01-02T13:00:00.000Z" } };
    const parsed = parseHostUpdateView(view(stale));
    expect(parsed?.update.state === "ready" && updateOfferState(parsed.update.status)).toBe("update-blocked");
    expect(updateSettingsBadge(update(stale))).toEqual({ text: "Update blocked", tone: "warning" });
    apiMock.hostUpdate.mockResolvedValue(view(stale));
    apiMock.hostUpdateOperation.mockResolvedValue({ operation: null });
    const { unmount } = render(<HostUpdateIndicator />);
    expect(await screen.findByRole("button", { name: "Update blocked. Open updates" })).toBeVisible();
    unmount();
    resetHostUpdateState();
    render(<HostUpdatesScreen layout="split" onClose={() => undefined} />);
    expect(await screen.findByRole("heading", { name: "Update blocked" })).toBeVisible();
    // A stale offer without blockers is not flagged anywhere.
    const staleOffer = { ...applyAvailable, stale: true, staleReason: "check_failed" as const };
    const staleParsed = parseHostUpdateView(view(staleOffer));
    expect(staleParsed?.update.state === "ready" && updateOfferState(staleParsed.update.status)).toBe("none");
    expect(updateSettingsBadge(update(staleOffer))?.text).not.toMatch(/^Update/u);
  });

  it("validates new typed reasons and an operation's cause, keeps older payloads, and degrades malformed parts locally", () => {
    // An older host: one reason with code and message only, no unverified, build tool or failure.
    const older = parseHostUpdateView(view(applyDisabled));
    expect(older?.update).toMatchObject({ state: "ready", status: { apply: { available: false, reasons: applyDisabled.apply.reasons } } });
    expect(older?.update.state === "ready" && older.update.status.apply).not.toHaveProperty("unverified");
    expect(parseHostUpdateOperation({ operation: applyFailed })).not.toHaveProperty("failure");
    // Newer: typed reasons with remedy and services, unverified (first move only) and the build tool.
    const parsed = parseHostUpdateView(view(readinessBlocked));
    expect(parsed?.update.state === "ready" && parsed.update.status.apply).toEqual(readinessBlocked.apply);
    expect(parseHostUpdateView(view(firstMoveCandidate))?.update).toMatchObject({ status: { apply: { unverified: firstMoveCandidate.apply.unverified } } });
    // Malformed parts: a service without an opaque id or reason (counted, never dropped silently), a non-string remedy,
    // an unknown tool source, a non-string unverified item, a reason without a valid code.
    const malformed = parseHostUpdateView(view({ ...readinessBlocked, apply: {
      available: false, mode: "update", unverified: [7], buildTool: { source: "corepack", version: "11.18.0" }, readinessCheckedAt: "yesterday",
      reasons: [{ code: "inventory_incomplete", message: "m", remedy: 7, services: [
        { id: "com.mono-agent.comet-0123abcd", displayName: "comet", reason: "r" }, { id: "svc_0000000000000004", displayName: "comet" },
        { id: "svc_0000000000000005", displayName: "delta", reason: "r" },
      ] }, { code: 9, message: "m" }, { code: "Not A Code", message: "m" }, { code: "x".repeat(65), message: "m" }],
    } as never }));
    expect(malformed?.update.state === "ready" && malformed.update.status.apply).toEqual({
      available: false, mode: "update",
      reasons: [{ code: "inventory_incomplete", message: "m", services: [{ id: "svc_0000000000000005", displayName: "delta", reason: "r" }], unlistedServices: 2 }],
    });
    // Bounds: messages and remedies are cut; the build tool needs an in-place update and an exact, short X.Y.Z version.
    const long = parseHostUpdateView(view({ ...readinessBlocked, apply: { ...readinessBlocked.apply,
      buildTool: { source: "host", version: `${"9".repeat(10_000)}.0.0` },
      reasons: [{ code: "checkout_dirty", message: "m".repeat(10_000), remedy: "r".repeat(10_000) }] } as never }));
    const longApply = long?.update.state === "ready" ? long.update.status.apply : undefined;
    expect(longApply?.buildTool).toBeUndefined();
    expect(longApply?.reasons[0]!.message.length).toBeLessThanOrEqual(600);
    expect(longApply?.reasons[0]!.remedy!.length).toBeLessThanOrEqual(600);
    const moveTool = parseHostUpdateView(view({ ...firstMoveCandidate, apply: { ...firstMoveCandidate.apply, buildTool: { source: "host", version: "11.18.0" } } as never }));
    expect(moveTool?.update.state === "ready" && moveTool.update.status.apply).not.toHaveProperty("buildTool");
    // In place, a host pnpm known only by running it is listed as unverified too.
    const inPlace = parseHostUpdateView(view({ ...applyAvailable, apply: { ...applyAvailable.apply, mode: "update", unverified: ["The pnpm on this host is checked when the update runs."] } }));
    expect(inPlace?.update.state === "ready" && inPlace.update.status.apply.unverified).toEqual(["The pnpm on this host is checked when the update runs."]);
    // Over the host's bound (256 named services): the rest are counted.
    const many = parseHostUpdateView(view({ ...readinessBlocked, apply: { ...readinessBlocked.apply, reasons: [{ ...readinessBlocked.apply.reasons[0]!,
      services: Array.from({ length: 300 }, (_, index) => ({ id: `svc_${index.toString(16).padStart(16, "0")}`, displayName: `a${String(index)}`, reason: "r" })) }] } }));
    const manyReason = many?.update.state === "ready" ? many.update.status.apply.reasons[0] : undefined;
    expect([manyReason?.services?.length, manyReason?.unlistedServices]).toEqual([256, 44]);
    expect(parseHostUpdateOperation({ operation: { ...moveFailedTool, failure: { ...moveFailedTool.failure!, code: "Build Tool" } } })).not.toHaveProperty("failure");
    expect(parseHostUpdateOperation({ operation: moveFailedTool })?.failure).toEqual(moveFailedTool.failure);
    expect(parseHostUpdateOperation({ operation: { ...moveFailedTool, failure: { code: "x", message: "m" } } })).not.toHaveProperty("failure");
  });
});
