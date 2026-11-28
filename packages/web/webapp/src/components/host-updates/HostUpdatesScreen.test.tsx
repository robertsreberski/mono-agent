import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMock = vi.hoisted(() => ({ hostUpdate: vi.fn(), checkHostUpdate: vi.fn() }));
vi.mock("../../api", () => ({ api: apiMock }));

import { resetHostUpdateState } from "../../host-update";
import {
  availableNightly, checkFailed, neverChecked, notOffered, restartPending, stableNotes, upToDate, view,
} from "../../test/host-update-fixtures";
import type { HostUpdateView } from "../../types";
import { HostUpdateIndicator } from "./HostUpdateIndicator";
import { HostUpdatesScreen } from "./HostUpdatesScreen";

beforeEach(() => { resetHostUpdateState(); apiMock.hostUpdate.mockReset(); apiMock.checkHostUpdate.mockReset(); });
afterEach(() => { vi.useRealTimers(); });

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
    const services = screen.getByRole("region", { name: "Services" });
    expect(within(services).getByText("This install")).toBeVisible();
    expect(within(services).getByText("Managed elsewhere")).toBeVisible();
    expect(within(services).getByText("Unknown")).toBeVisible();
    expect(within(services).getAllByText("Needs restart")).toHaveLength(1);
    expect(within(services).getByText(/Running 0\.27\.0 · cccccccc \(older than install\)/u)).toBeVisible();
    expect(screen.getByText("Source checkout")).toBeVisible();
    expect(screen.getByText("0.27.1 · aaaaaaaa")).toBeVisible();
    expect(screen.getByText(/Applying updates is done from the CLI in a later version/u)).toBeVisible();
  });

  it("renders stable release notes as plain text", async () => {
    await renderWith(view(stableNotes));
    const notes = await screen.findByText(/Highlights/u);
    expect(notes.textContent).toContain("[link](javascript:alert(1)) stays text");
    expect(notes.querySelector("a, img")).toBeNull();
    expect(screen.getByText("Version 0.28.0 is available.")).toBeVisible();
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
    expect(await screen.findByText(/reported by the managed console on macOS/u)).toBeVisible();
    expect(screen.queryByRole("button", { name: /Check now/u })).toBeNull();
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

  it("shows a server-side scheduled check as in flight", async () => {
    await renderWith(view(availableNightly, true));
    expect(await screen.findByRole("button", { name: "Checking…" })).toBeDisabled();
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
